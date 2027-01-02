import { cleanTrash, expireUpload, purgeTree, recycle, restoreTree, trashRoots } from './trash.js';
import { all, body, check, day, filename, found, hex, json, MiB, now, one, PART, positive, readBytes, run, uploadLength, uuid } from './core.js';
import { attachment, copy, detect, discard, findFolder, fingerprint, inspect, liveFile, objectKey, preflight,
  saveFile, stream, sweep } from './storage.js';

export async function list(c) {
  const params = c.url.searchParams;
  const trash = params.get('trash') === '1';
  const q = (params.get('q') || '').slice(0,180);
  const folder = await findFolder(c, params.get('folder'));
  if (trash) {
    const rows=await all(c,trashRoots+' AND instr(lower(e.name),lower(?))>0 ORDER BY e.deleted_at DESC',q);
    return json({folder:null,folders:[],files:rows.map(r=>({
      id:r.id,type:r.type,name:r.name,size:r.bytes,deleted_at:r.deleted_at,purging:r.purging
    }))});
  }
  const folders = q ? [] : await all(c,
    'SELECT id,name FROM folders WHERE deleted_at IS NULL AND parent_id IS ? ORDER BY name', folder?.id || null);
  const files = await all(c, 'SELECT id,name,size,mime,created_at,deleted_at FROM files WHERE deleted_at IS NULL' +
    (q ? ' AND instr(lower(name),lower(?))>0' : ' AND folder_id IS ?') +
    ' ORDER BY COALESCE(deleted_at,created_at) DESC', ...(q ? [q] : [folder?.id || null]));
  return json({ folders, folder, files });
}
export async function mkdir(c) {
  const data = await body(c);
  const parent = await findFolder(c, data.parent);
  const id = uuid();
  await run(c, 'INSERT INTO folders(id,parent_id,name,created_at) VALUES(?,?,?,?)', id, parent?.id || null, filename(data.name), now());
  return json({ id });
}
export async function folders(c) {
  return json(await all(c, 'SELECT id,path FROM folder_paths ORDER BY path'));
}
// PATCH：改名和/或移动（parent 为目标文件夹 id，空字符串=根目录）。批量移动逐个调用本接口。
export async function rename(c, id) {
  const folder = c.url.pathname.startsWith('/api/drive/folders/');
  const data = await body(c);
  const sets = [], args = [];
  if (data.name != null) { sets.push('name=?'); args.push(filename(data.name)); }
  if (data.parent != null) {
    const target = await findFolder(c, data.parent);
    if (folder && target) {
      check(target.id !== id, 400, '不能把文件夹移进它自己');
      const paths = await all(c, 'SELECT id,path FROM folder_paths WHERE id IN (?,?)', id, target.id);
      const self = paths.find(r => r.id === id), dest = paths.find(r => r.id === target.id);
      check(self && dest && !dest.path.startsWith(self.path + '/'), 400, '不能把文件夹移进它的子文件夹');
    }
    sets.push(folder ? 'parent_id=?' : 'folder_id=?');
    args.push(target?.id || null);
  }
  check(sets.length, 400, '没有要修改的内容');
  sets.push('updated_at=?'); args.push(now(), id);
  const stmt = `UPDATE ${folder ? 'folders' : 'files'} SET ${sets.join(',')} WHERE id=? AND deleted_at IS NULL`;
  found((await run(c, stmt, ...args)).meta.changes);
  return json();
}
export async function rmdir(c, id) {
  await findFolder(c, id);
  const r = await run(c, `UPDATE folders SET deleted_at=?,deleted_by='admin',trash_id=id,
    original_parent=parent_id,parent_id=NULL,
    original_path=COALESCE((SELECT path FROM folder_paths WHERE id=folders.parent_id),'')||'/'||name
    WHERE id=? AND deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM folders WHERE parent_id=?)
    AND NOT EXISTS(SELECT 1 FROM files WHERE folder_id=? AND deleted_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM uploads WHERE folder_id=?)`,now(),id,id,id,id);
  check(r.meta.changes, 409, '只能删除没有文件、子目录和进行中上传的空文件夹');
  return json();
}
export async function trash(c, id) {
  return json(await recycle(c,id,'file','admin'));
}
const targetType = c => c.url.pathname.startsWith('/api/drive/folders/')?'folder':'file';
export async function restore(c, id) {
  return json(await restoreTree(c,id,targetType(c)));
}
export async function purge(c, id) {
  found(await purgeTree(c,id,targetType(c),now(),false));
  return json();
}
export async function download(c, id) {
  return stream(c, await liveFile(c, id), c.url.searchParams.get('preview') === '1');
}
export async function upload(c) {
  const size = uploadLength(c.req);
  check(size <= 16 * MiB, 413, '大文件请使用分片上传');
  const name = filename(c.url.searchParams.get('name'));
  const folder = (await findFolder(c, c.url.searchParams.get('folder')))?.id;
  await preflight(c, size);
  const data = await readBytes(c.req, size, { exact: true });
  const key = objectKey('drive');
  try {
    await c.env.BUCKET.put(key, data);
    const mime = await inspect(c, key, size, name, c.req.headers.get('content-type') || '');
    const sha256=hex(await crypto.subtle.digest('SHA-256',data));
    return json(await saveFile(c, { key, name, folder, size, mime, sha256 }));
  } catch (e) {
    await discard(c, [key]);
    throw e;
  }
}
export async function saveAttachment(c, id) {
  const row = await attachment(c, id);
  const folder = (await findFolder(c, c.url.searchParams.get('folder')))?.id;
  await preflight(c, row.size);
  const key = objectKey('drive');
  try {
    await copy(c, row, key);
    const {sha256}=await fingerprint(found(await c.env.BUCKET.get(key)),row.size);
    return json(await saveFile(c, { key, folder, name: row.original_name, size: row.size, mime: row.mime, sha256 }));
  } catch (e) {
    await discard(c, [key]);
    throw e;
  }
}

export async function initiate(c) {
  const data = await body(c);
  const name = filename(data.name);
  const size = positive(data.size);
  const folder = (await findFolder(c, data.folder))?.id || null;
  await preflight(c, size);
  const id = uuid();
  const key = objectKey('drive');
  const multi = await c.env.BUCKET.createMultipartUpload(key);
  try {
    await run(c, 'INSERT INTO uploads(id,folder_id,object_key,provider_id,name,size,claimed_type,created_at)' +
      ' VALUES(?,?,?,?,?,?,?,?)', id, folder, key, multi.uploadId, name, size,
      typeof data.type === 'string' ? data.type.slice(0,120) : '', now());
  } catch (e) {
    await multi.abort();
    throw e;
  }
  return json({ uploadId: id, partSize: PART });
}
const pending = async (c, id) => found(await one(c, `SELECT * FROM uploads WHERE id=? AND sha256 IS NULL
  AND (folder_id IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id=uploads.folder_id AND deleted_at IS NULL))`,
  id), '上传任务不存在或已过期');
const resume = (c, row) => c.env.BUCKET.resumeMultipartUpload(row.object_key, row.provider_id);
const parts = (c, id) => all(c, 'SELECT part_number AS partNumber,etag FROM parts WHERE upload_id=? ORDER BY part_number', id);
export async function status(c, id) {
  const row = await pending(c, id);
  return json({ name: row.name, size: row.size, partSize: PART, parts: (await parts(c,id)).map(p => p.partNumber) });
}
export async function part(c, id, number) {
  const row = await pending(c, id);
  check(!row.finishing, 409, '上传正在结束');
  const n = positive(Number(number), Math.ceil(row.size / PART));
  const size = Math.min(PART, row.size - (n - 1) * PART);
  check(uploadLength(c.req) === size, 400, '分片长度不符');
  await preflight(c, row.size);
  const data = await readBytes(c.req, size, { exact: true, overflowStatus: 400 });
  const { etag } = await resume(c, row).uploadPart(n, data);
  await run(c, 'INSERT INTO parts VALUES(?,?,?,?,?) ON CONFLICT(upload_id,part_number) DO UPDATE SET etag=excluded.etag',
    uuid(), id, n, etag, size);
  return json({ partNumber: n });
}
async function lock(c, id) {
  const row = await pending(c, id);
  check((await run(c, 'UPDATE uploads SET finishing=1,lease_until=? WHERE id=? AND finishing=0', now()+3600,id)).meta.changes,
    409, '上传正在结束');
  return row;
}
export async function complete(c, id) {
  const row = await lock(c, id);
  const multi = resume(c,row);
  let completed = false;
  let saved;
  try {
    const uploaded = await parts(c,id);
    check(uploaded.length === Math.ceil(row.size / PART), 409, '尚有分片未上传');
    await preflight(c, row.size);
    await multi.complete(uploaded);
    completed = true;
    const {sha256,prefix}=await fingerprint(found(await c.env.BUCKET.get(row.object_key)),row.size);
    const mime=detect(prefix,row.name,row.claimed_type);
    saved = await saveFile(c, { folder: row.folder_id, key: row.object_key, name: row.name, size: row.size, mime, sha256 });
  } catch (e) {
    if (completed) {
      await discard(c, [row.object_key]);
      await run(c, 'DELETE FROM uploads WHERE id=?', id);
    } else {
      await run(c, 'UPDATE uploads SET finishing=0 WHERE id=?', id);
    }
    throw e;
  }
  await run(c, 'DELETE FROM uploads WHERE id=?', id);
  return json(saved);
}
export async function abort(c, id) {
  const row = await lock(c, id);
  try { await resume(c,row).abort(); }
  catch (e) {
    await run(c, 'UPDATE uploads SET finishing=0 WHERE id=?', id);
    throw e;
  }
  await run(c, 'DELETE FROM uploads WHERE id=?', id);
  return json();
}
export async function cleanup(env, time=now()) {
  const c = { env };
  await run(c, 'DELETE FROM rate_limits WHERE expires_at<=?', time);
  await run(c, 'DELETE FROM sessions WHERE expires_at<=?', time);
  await cleanTrash(c,time);
  await sweep(c).catch(()=>{});
  const old = await all(c, 'SELECT * FROM uploads WHERE created_at<?', time - 6 * day);
  for (const row of old) await expireUpload(c,row,time).catch(()=>{});
  const stages=await all(c,`SELECT object_key FROM staged_puts WHERE reap_at<?
    AND NOT EXISTS(SELECT 1 FROM uploads WHERE stage_key=staged_puts.object_key)`,time);
  for (const row of stages) {
    try {
      await env.BUCKET.delete(row.object_key);
      await run(c,'DELETE FROM staged_puts WHERE object_key=?',row.object_key);
    } catch { /* 保留记录，下一小时重试 */ }
  }
}
