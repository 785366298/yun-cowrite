import { all, check, filename, found, now, one, positive, run, sql, uuid } from './core.js';
import { copy, discard, fileHash, findFolder, guard, liveFile, objectKey, preflight } from './storage.js';
import { conflict, ensureFree, freeName, recycle, retention, trashRoots } from './trash.js';

const live=`SELECT e.*,COALESCE(p.path,'')||'/'||e.name AS path FROM drive_entries e
  LEFT JOIN folder_paths p ON e.parent_id=p.id WHERE e.deleted_at IS NULL
  AND (e.parent_id IS NULL OR p.id IS NOT NULL)`;
const entry=async(c,id)=>found(await one(c,live+' AND e.id=?',id));
const parentId=async(c,data,defaultId=null)=>Object.hasOwn(data,'parent')?
  (await findFolder(c,data.parent))?.id||null:defaultId;
function describe(r) {
  return {id:r.id,parent:r.parent_id,name:r.name,path:r.path,type:r.type,size:r.size,
    mime:r.mime,sha256:r.sha256,createdAt:r.created_at,updatedAt:r.updated_at};
}
function page(c) {
  const query=c.url.searchParams;
  const page=positive(Number(query.get('page')??1),10000);
  const limit=positive(Number(query.get('limit')??50),100);
  return {page,limit,offset:(page-1)*limit};
}
export async function listing(c) {
  const query=c.url.searchParams;
  const {page:p,limit,offset}=page(c);
  const folder=await findFolder(c,query.get('folder'));
  const q=query.get('q')||'';
  const sort=query.get('sort')??'name';
  const columns={name:'name COLLATE NOCASE',size:'size',createdAt:'created_at',updatedAt:'updated_at'};
  const order=query.get('order')??'asc';
  check(Object.hasOwn(columns,sort) && ['asc','desc'].includes(order) && q.length<=180);
  const scoped=!q || query.has('folder');
  const rows=await all(c,live+(scoped?' AND e.parent_id IS ?':'')+
    ' AND instr(lower(e.name),lower(?))>0 ORDER BY e.'+columns[sort]+' '+order+',e.id LIMIT ? OFFSET ?',
    ...(scoped?[folder?.id||null]:[]),q,limit+1,offset);
  return {page:p,limit,more:rows.length>limit,items:rows.slice(0,limit).map(describe)};
}
export async function detail(c,id) {
  const r=await entry(c,id);
  if (r.type==='folder') return describe(r);
  if (!r.sha256) r.sha256=await fileHash(c,await liveFile(c,id));
  const shares=await all(c,`SELECT id,created_at AS createdAt,expires_at AS expiresAt,downloads,
    max_downloads AS max,revoked,password_hash IS NOT NULL AS protected FROM shares
    WHERE file_id=? ORDER BY created_at DESC`,id);
  return {...describe(r),shares};
}
export async function mkdir(c,data) {
  const parent=await parentId(c,data),name=filename(data.name);
  const id=uuid();
  conflict((await run(c,`INSERT INTO folders(id,parent_id,name,created_at)
    SELECT ?,?,?,? WHERE ${freeName}`,id,parent,name,now(),parent,name,'')).meta.changes);
  c.fileId=id;
  return {id};
}
export async function edit(c,id,data) {
  check(data.name!==undefined || data.parent!==undefined);
  c.action=data.parent===undefined?'rename':data.name===undefined?'move':'move_rename';
  const r=await entry(c,id);
  const parent=await parentId(c,data,r.parent_id);
  const name=data.name===undefined?r.name:filename(data.name);
  const folder=r.type==='folder';
  const column=folder?'parent_id':'folder_id';
  // 迁移中的触发器在同一条 UPDATE 内检查父夹仍有效且没有环。
  const result=await run(c,`UPDATE ${folder?'folders':'files'} SET name=?,${column}=?,updated_at=?
    WHERE id=? AND deleted_at IS NULL AND name=? AND ${column} IS ? AND ${freeName}`,
    name,parent,now(),id,r.name,r.parent_id,parent,name,id);
  conflict(result.meta.changes);
  return {id,name,parent};
}

export async function duplicate(c,id,data) {
  const root=await entry(c,id);
  const parent=await parentId(c,data,root.parent_id);
  const name=data.name===undefined?root.name:filename(data.name);
  await ensureFree(c,parent,name);
  const rows=await all(c,`WITH RECURSIVE tree(id,depth) AS (
      SELECT id,0 FROM drive_entries WHERE id=? AND deleted_at IS NULL
      UNION ALL SELECT e.id,t.depth+1 FROM drive_entries e JOIN tree t ON e.parent_id=t.id
        WHERE e.deleted_at IS NULL)
    SELECT e.*,t.depth,f.object_key,f.original_name FROM tree t JOIN drive_entries e ON e.id=t.id
      LEFT JOIN files f ON f.id=t.id ORDER BY t.depth,e.id`,id);
  found(rows.length);
  const total=rows.reduce((n,r)=>n+r.size,0);
  await preflight(c,total);
  const ids=new Map(rows.map(r=>[r.id,uuid()]));
  check(!ids.has(parent) || root.type!=='folder',409,'不能将目录复制到自身或子目录');
  const newId=ids.get(id);
  const names=new Set(),keys=[],batch=[];
  const g=guard(c,total);
  const at=now();
  // 首条插入原子复核整树容量和目标名称，其余记录只随新根插入，一次 batch 提交。
  try {
    for (const r of rows) {
      const target=r.depth?ids.get(r.parent_id):parent;
      const title=r.depth?r.name:name;
      const path=JSON.stringify([target,title]);
      conflict(!names.has(path));
      names.add(path);
      const gate=r.depth?[' WHERE EXISTS(SELECT 1 FROM folders WHERE id=?)',newId]:
        [g.query+' AND '+freeName+' AND EXISTS(SELECT 1 FROM drive_entries WHERE id=? AND deleted_at IS NULL)',
          ...g.params,parent,name,'',id];
      const [where,...args]=gate;
      if (r.type==='folder') {
        batch.push(sql(c,'INSERT INTO folders(id,parent_id,name,created_at) SELECT ?,?,?,?'+where,
          ids.get(r.id),target,title,at,...args));
      } else {
        const key=objectKey('drive');
        keys.push(key);
        if (!r.sha256) r.sha256=await fileHash(c,r);
        await copy(c,r,key);
        batch.push(sql(c,`INSERT INTO files(id,folder_id,name,original_name,object_key,size,mime,created_at,sha256)
          SELECT ?,?,?,?,?,?,?,?,?`+where,ids.get(r.id),target,title,r.original_name,key,r.size,r.mime,at,r.sha256,...args));
      }
    }
    if (!(await c.env.DB.batch(batch))[0].meta.changes) {
      await preflight(c,total);
      conflict(false);
    }
    return {id:newId,size:total};
  } catch (err) {
    if (!await one(c,'SELECT 1 FROM drive_entries WHERE id=?',newId)) await discard(c,keys);
    throw err;
  }
}
export async function closeShare(c,id,data) {
  await liveFile(c,id);
  const shareId=data.shareId??c.url.searchParams.get('shareId');
  check(shareId===null || typeof shareId==='string');
  const result=await run(c,'UPDATE shares SET revoked=1 WHERE file_id=? AND (? IS NULL OR id=?)',
    id,shareId,shareId);
  if (shareId!==null) found(result.meta.changes);
  return {closed:result.meta.changes};
}
export async function remove(c,id) {
  return recycle(c,id,(await entry(c,id)).type,'muse');
}
export async function trash(c) {
  const {page:p,limit,offset}=page(c);
  const rows=await all(c,trashRoots+' ORDER BY e.deleted_at DESC,e.id LIMIT ? OFFSET ?',limit+1,offset);
  return {page:p,limit,more:rows.length>limit,items:rows.slice(0,limit).map(r=>({
    id:r.id,type:r.type,name:r.name,originalPath:r.original_path,size:r.bytes,sha256:r.sha256,
    deletedAt:r.deleted_at,purgeAfter:r.deleted_at+retention,source:r.deleted_by,purging:!!r.purging
  }))};
}
