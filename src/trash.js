import { all, check, day, found, now, one, run, sql, uuid } from './core.js';

export const retention = 7 * day;
export const freeName = `NOT EXISTS(SELECT 1 FROM drive_entries
  WHERE parent_id IS ? AND name=? AND deleted_at IS NULL AND id<>?)`;
export const conflict = ok => check(ok,409,'名称重复或目录状态已变化');
export async function ensureFree(c,parent,name,except='') {
  conflict(await one(c,'SELECT 1 WHERE '+freeName,parent,name,except));
}
export const trashRoots = `SELECT e.*,
  CASE WHEN type='file' THEN size ELSE COALESCE((SELECT SUM(size) FROM files WHERE trash_id=e.id),0) END AS bytes,
  EXISTS(SELECT 1 FROM trash_locks WHERE id=e.id) AS purging
  FROM drive_entries e WHERE e.trash_id=e.id`;

const tree = `WITH RECURSIVE tree(id,path) AS MATERIALIZED (
  SELECT id,path FROM folder_paths WHERE id=?
  UNION ALL SELECT f.id,t.path||'/'||f.name FROM folders f JOIN tree t ON f.parent_id=t.id
  WHERE f.deleted_at IS NULL)`;
export async function recycle(c,id,type,source) {
  const at=now();
  const mark='deleted_at=?,deleted_by=?,trash_id=?';
  const batch=[];
  if (type==='folder') {
    // 整批原子标记，已独立删除的项目不改变时间和批次。仅断开树根到原父夹的关联。
    batch.push(sql(c,tree+` UPDATE files SET ${mark},original_parent=folder_id,
      original_path=(SELECT path FROM tree WHERE id=files.folder_id)||'/'||name
      WHERE deleted_at IS NULL AND folder_id IN (SELECT id FROM tree)`,id,at,source,id));
    batch.push(sql(c,tree+` UPDATE folders SET ${mark},original_parent=parent_id,
      original_path=(SELECT path FROM tree WHERE id=folders.id)
      WHERE id IN (SELECT id FROM tree)`,id,at,source,id));
    batch.push(sql(c,'UPDATE folders SET parent_id=NULL WHERE id=? AND trash_id=?',id,id));
  } else {
    batch.push(sql(c,`UPDATE files SET ${mark},original_parent=folder_id,folder_id=NULL,
      original_path=COALESCE((SELECT path FROM folder_paths WHERE id=files.folder_id),'')||'/'||name
      WHERE id=? AND deleted_at IS NULL`,at,source,id,id));
  }
  batch.push(sql(c,`UPDATE shares SET revoked=1
    WHERE file_id IN (SELECT id FROM files WHERE trash_id=?)`,id));
  const result=await c.env.DB.batch(batch);
  found(result[type==='folder'?1:0].meta.changes);
  return {id,deletedAt:at,purgeAfter:at+retention};
}

export async function restoreTree(c,id,type) {
  const row=found(await one(c,trashRoots+' AND e.id=?',id));
  found(!type || type===row.type);
  check(!row.purging,409,'已开始清除，无法恢复');
  let parent=row.original_parent;
  if (parent && !await one(c,'SELECT 1 FROM folders WHERE id=? AND deleted_at IS NULL',parent)) {
    const name='恢复的文件';
    await run(c,`INSERT OR IGNORE INTO folders(id,parent_id,name,created_at)
      SELECT ?,NULL,?,? WHERE ${freeName}`,uuid(),name,now(),null,name,'');
    const dest=await one(c,'SELECT id FROM folders WHERE parent_id IS NULL AND name=? AND deleted_at IS NULL',name);
    conflict(dest);
    parent=dest.id;
  }
  const folder=row.type==='folder';
  const clear='deleted_at=NULL,deleted_by=NULL,trash_id=NULL,original_parent=NULL,original_path=NULL,updated_at=?';
  const at=now();
  const batch=[sql(c,`UPDATE ${folder?'folders':'files'} SET ${folder?'parent_id':'folder_id'}=?,${clear}
    WHERE id=? AND trash_id=? AND deleted_at=? AND NOT EXISTS(SELECT 1 FROM trash_locks WHERE id=?)
    AND ${freeName}`,parent,at,id,id,row.deleted_at,id,parent,row.name,id)];
  if (folder) {
    for (const table of ['folders','files']) batch.push(sql(c,`UPDATE ${table} SET ${clear}
      WHERE trash_id=? AND EXISTS(SELECT 1 FROM folders WHERE id=? AND deleted_at IS NULL)`,at,id,id));
  }
  conflict((await c.env.DB.batch(batch))[0].meta.changes);
  return {id,parent};
}

// 过期上传和文件夹中的残留任务共用清理路径。存储失败时保留任务和分片回执。
export async function expireUpload(c,row,time) {
  const owner=uuid();
  const claimed=await run(c,`UPDATE uploads SET finishing=1,owner=?,lease_until=? WHERE id=?
    AND (finishing=0 OR lease_until<=? OR (lease_until IS NULL AND created_at<?))`,
    owner,time+3600,row.id,time,time-6*day);
  if (!claimed.meta.changes) return;
  try {
    const bucket=c.env.BUCKET;
    if (row.provider_id) await bucket.resumeMultipartUpload(row.object_key,row.provider_id).abort();
    if (!await one(c,'SELECT 1 FROM files WHERE object_key=?',row.object_key)) await bucket.delete(row.object_key);
    if (row.stage_key) await bucket.delete(row.stage_key);
    await run(c,'DELETE FROM uploads WHERE id=? AND owner=?',row.id,owner);
  } catch (err) {
    await run(c,'UPDATE uploads SET lease_until=0 WHERE id=? AND owner=?',row.id,owner);
    throw err;
  }
}
function purgeLog(c,rows,action,result,request,time,owned) {
  return rows.map(row=>sql(c,`INSERT INTO muse_audit(id,request_id,action,file_id,result,created_at,deleted_at)
    SELECT ?,?,?,?,?,?,? WHERE ${owned.sql}`,uuid(),request,action,row.id,result,time,row.deleted_at,...owned.args));
}

// 只有管理员路由和定时任务调用。先独占整个批次，存储完全清理后才提交元数据删除和成功审计。
export async function purgeTree(c,id,type,time,automatic) {
  const owner=uuid();
  const action=automatic?'auto_purge':'admin_purge';
  const claim=await run(c,`INSERT INTO trash_locks(id,owner,lease_until)
    SELECT id,?,? FROM drive_entries WHERE id=? AND type=? AND trash_id=id AND (? OR deleted_at<?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until
    WHERE trash_locks.lease_until<=?`,owner,time+3600,id,type,+!automatic,time-retention,time);
  if (!claim.meta.changes) return false;
  const owned={sql:'EXISTS(SELECT 1 FROM trash_locks WHERE id=? AND owner=?)',args:[id,owner]};
  const rows=await all(c,`SELECT f.id,f.object_key,f.deleted_at,f.purged_at,s.object_key AS stage
    FROM files f LEFT JOIN staged_puts s ON s.file_id=f.id WHERE f.trash_id=?
    UNION ALL SELECT id,NULL,deleted_at,NULL,NULL FROM folders WHERE id=? AND trash_id=?`,id,id,id);
  try {
    const jobs=await all(c,`SELECT * FROM uploads WHERE folder_id IN (SELECT id FROM folders WHERE trash_id=?)
      OR object_key IN (SELECT object_key FROM files WHERE trash_id=?)`,id,id);
    for (const row of jobs) await expireUpload(c,row,time);
    for (const row of rows) {
      if (!row.object_key || row.purged_at!=null) continue;
      if (row.stage) await c.env.BUCKET.delete(row.stage);
      await c.env.BUCKET.delete(row.object_key);
      const marked=await run(c,`UPDATE files SET purged_at=? WHERE id=? AND trash_id=? AND ${owned.sql}`,
        time,row.id,id,...owned.args);
      if (!marked.meta.changes) return false;
    }
    const guarded=query=>sql(c,query+' AND '+owned.sql,id,...owned.args);
    const result=await c.env.DB.batch([
      ...purgeLog(c,rows,action,'ok',owner,time,owned),
      sql(c,`DELETE FROM staged_puts WHERE reap_at<? AND file_id IN
        (SELECT id FROM files WHERE trash_id=?) AND ${owned.sql}`,time,id,...owned.args),
      guarded('DELETE FROM files WHERE trash_id=?'),
      // 解除同批子目录的 RESTRICT 外键，再整批删除。
      guarded('UPDATE folders SET parent_id=NULL WHERE trash_id=?'),
      guarded('DELETE FROM folders WHERE trash_id=?'),
      sql(c,'DELETE FROM trash_locks WHERE id=? AND owner=?',id,owner)
    ]);
    return !!result.at(-1).meta.changes;
  } catch (err) {
    // 即使只删了部分版本也禁止恢复。下一轮按相同键幂等重试。
    await c.env.DB.batch([...purgeLog(c,rows,action,'failed',owner,time,owned),
      sql(c,'UPDATE trash_locks SET lease_until=0 WHERE id=? AND owner=?',id,owner)]);
    if (!automatic) throw err;
    return false;
  }
}

export async function cleanTrash(c,time) {
  const due=await all(c,`SELECT id,type FROM drive_entries WHERE deleted_at<? AND id=trash_id
    ORDER BY deleted_at,id`,time-retention);
  for (const row of due) await purgeTree(c,row.id,row.type,time,true);
}
