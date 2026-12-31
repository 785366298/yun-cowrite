import { check, day, filename, found, hash, now, one, PART, positive, run, sql, uuid } from './core.js';
import { detect, fileHash, findFolder, fingerprint, guard, liveFile, objectKey, preflight } from './storage.js';
import { conflict, ensureFree, freeName } from './trash.js';

const count=row=>Math.ceil(row.size/PART);
const length=(row,n)=>Math.min(PART,row.size-(n-1)*PART);
const multipart=(c,row)=>c.env.BUCKET.resumeMultipartUpload(row.object_key,row.provider_id);
const available=c=>check(c.env.BUCKET.presign,503,'未配置 B2 直传');
async function pending(c,id) {
  const row=found(await one(c,`SELECT * FROM uploads WHERE id=? AND sha256 IS NOT NULL AND created_at>=?`,
    id,now()-6*day),'上传任务不存在或已过期');
  check(!row.finishing || row.lease_until<=now(),409,'上传正在结束');
  await findFolder(c,row.folder_id);
  await ensureFree(c,row.folder_id,row.name);
  await preflight(c,row.size);
  return row;
}

async function create(c,data) {
  const name=filename(data.name);
  const {size,mime,sha256}=data;
  check(Number.isSafeInteger(size) && size>=0 && typeof mime==='string' &&
    /^[\w.+-]+\/[\w.+-]+$/.test(mime) && mime.length<=120);
  check(typeof sha256==='string' && /^[0-9a-f]{64}$/i.test(sha256),400,'请输入 SHA-256 十六进制摘要');
  const folder=(await findFolder(c,data.folder))?.id||null;
  await ensureFree(c,folder,name);
  await preflight(c,size);
  const key=objectKey('drive'),id=uuid();
  const stage=size<=PART?objectKey('stage'):null;
  // 先登记随机键，即使初始化分片时连接中断，也能按键找回和中止未完成的上传。
  await run(c,`INSERT INTO uploads(id,folder_id,name,size,claimed_type,sha256,object_key,provider_id,stage_key,created_at)
    VALUES(?,?,?,?,?,?,?,'',?,?)`,id,folder,name,size,mime,sha256.toLowerCase(),key,stage,now());
  if (!stage) {
    const multi=await c.env.BUCKET.createMultipartUpload(key);
    const saved=await run(c,'UPDATE uploads SET provider_id=? WHERE id=?',multi.uploadId,id);
    if (!saved.meta.changes) {
      await multi.abort();
      conflict(false);
    }
  }
  return id;
}

export async function init(c,data) {
  available(c);
  if (data.uploadId!==undefined) {
    check(typeof data.uploadId==='string' && Object.keys(data).every(k=>['uploadId','startPart'].includes(k)));
  }
  if (data.startPart!==undefined) check(data.uploadId && positive(data.startPart));
  const id=data.uploadId??await create(c,data);
  const row=await pending(c,id);
  c.fileId=id;
  const base={uploadId:id,size:row.size,sha256:row.sha256,expiresAt:row.created_at+6*day};
  if (row.stage_key) {
    await run(c,`INSERT INTO staged_puts(object_key,file_id,reap_at) VALUES(?,?,?)
      ON CONFLICT(object_key) DO UPDATE SET reap_at=MAX(reap_at,excluded.reap_at)`,row.stage_key,id,now()+3600);
    return {...base,multipart:false,...await c.env.BUCKET.presign('PUT',row.stage_key,{length:row.size})};
  }
  const total=count(row);
  const uploaded=data.uploadId ? (await multipart(c,row).listParts())
    .filter(p=>p.size===length(row,p.partNumber)).map(p=>p.partNumber) : [];
  const start=positive(data.startPart??1,total);
  const parts=[];
  let n=start;
  // 分页签发，默认从缺失片开始。回执由服务端直接向 B2 取，不信任客户端 ETag。
  for (;n<=total && parts.length<32;n++) {
    if (uploaded.includes(n)) continue;
    const size=length(row,n);
    parts.push({partNumber:n,size,...await c.env.BUCKET.presign('PUT',row.object_key,{
      length:size,partNumber:n,uploadId:row.provider_id
    })});
  }
  return {...base,multipart:true,partSize:PART,total,uploaded,parts,nextPart:n<=total?n:null};
}

async function receipt(c,id,key) {
  const saved=await one(c,`SELECT r.upload_id,r.key_hash,f.id,f.size,f.sha256 FROM upload_receipts r
    JOIN files f ON f.id=r.file_id WHERE r.upload_id=? OR r.key_hash=?`,id,key);
  if (!saved) return null;
  check(saved.upload_id===id && saved.key_hash===key,409,'幂等键或上传任务已使用');
  c.fileId=saved.id;
  return {id:saved.id,size:saved.size,sha256:saved.sha256};
}

async function uploadedObject(c,row) {
  const bucket=c.env.BUCKET;
  if (row.stage_key) {
    // 签过的 PUT 始终只指向临时键。最终对象完全由服务端写入，校验后不再可写。
    const staged=await bucket.get(row.stage_key);
    check(staged,409,'文件尚未上传');
    await staged.body?.cancel();
    check(staged.size===row.size,422,'实际文件长度不符');
    await bucket.copy(row.stage_key,row.object_key,row.size);
  } else {
    // 合并成功后若上次请求中断，直接从已合并对象继续校验。
    const existing=await bucket.get(row.object_key);
    if (existing) return existing;
    const multi=multipart(c,row);
    const parts=await multi.listParts();
    check(parts.length===count(row) && parts.every((p,i)=>p.partNumber===i+1 && p.size===length(row,i+1)),
      409,'尚有分片未上传或长度不符');
    await multi.complete(parts);
  }
  return found(await bucket.get(row.object_key));
}
export async function complete(c,id,data) {
  available(c);
  const raw=c.req.headers.get('idempotency-key')??data.idempotencyKey;
  check(typeof raw==='string' && /^[\w.-]{1,128}$/.test(raw),400,'请提供幂等键');
  const key=await hash(raw);
  const replay=await receipt(c,id,key);
  if (replay) return replay;
  const row=await pending(c,id);
  const owner=uuid();
  const lock=await run(c,`UPDATE uploads SET finishing=1,lease_until=?,owner=? WHERE id=?
    AND (finishing=0 OR lease_until<=?)`,now()+3600,owner,id,now());
  check(lock.meta.changes,409,'上传正在结束，请重试');
  try {
    const {sha256,prefix}=await fingerprint(await uploadedObject(c,row),row.size);
    check(sha256===row.sha256,422,'SHA-256 校验不符');
    const mime=detect(prefix,row.name,row.claimed_type);
    const g=guard(c,row.size);
    // 文件、幂等回执和任务移除同一事务提交。最终校验名称、目录、租约和实时额度。
    const [saved]=await c.env.DB.batch([
      sql(c,`INSERT INTO files(id,folder_id,name,original_name,object_key,size,mime,created_at,sha256)
        SELECT ?,?,?,?,?,?,?,?,? ${g.query} AND ${freeName}
        AND EXISTS(SELECT 1 FROM uploads WHERE id=? AND owner=?)`,id,row.folder_id,row.name,row.name,
      row.object_key,row.size,mime,now(),sha256,...g.params,row.folder_id,row.name,'',id,owner),
      sql(c,'INSERT INTO upload_receipts(upload_id,key_hash,file_id) SELECT ?,?,id FROM files WHERE id=?',id,key,id),
      sql(c,'DELETE FROM uploads WHERE id=? AND owner=? AND EXISTS(SELECT 1 FROM upload_receipts WHERE upload_id=?)',id,owner,id)
    ]);
    if (!saved.meta.changes) {
      await preflight(c,row.size);
      conflict(false);
    }
    if (row.stage_key) await c.env.BUCKET.delete(row.stage_key).catch(()=>{ /* staged_puts 过期后再清 */ });
    return {id,size:row.size,sha256};
  } catch (err) {
    // 不删除可能已提交的文件。校验失败时清除坏对象，存储故障仍可由过期任务重试。
    if ([415,422].includes(err.status) && await one(c,'SELECT 1 FROM uploads WHERE id=? AND owner=?',id,owner)) {
      try {
        await c.env.BUCKET.delete(row.object_key);
        if (row.stage_key) await c.env.BUCKET.delete(row.stage_key);
        await run(c,'DELETE FROM uploads WHERE id=? AND owner=?',id,owner);
      } catch { /* 下次清理继续处理 */ }
    }
    await run(c,'UPDATE uploads SET finishing=0,lease_until=NULL,owner=NULL WHERE id=? AND owner=?',id,owner);
    throw err;
  }
}

export async function download(c,id) {
  available(c);
  const row=await liveFile(c,id);
  const sha256=await fileHash(c,row);
  const signed=await c.env.BUCKET.presign('GET',row.object_key);
  await liveFile(c,id);
  return {...signed,size:row.size,sha256};
}
