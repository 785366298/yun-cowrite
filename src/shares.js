import { all, body, check, day, found, hash, ip, json, limit, limitedBody, now, one, positive, random, run, uuid } from './core.js';
import { matches, password } from './auth.js';
import { liveFile, stream } from './storage.js';

export async function create(c, file) {
  return json(await issue(c,file,await body(c)));
}
export async function issue(c,file,data) {
  await liveFile(c, file);
  const pw = data.password ? await password(data.password) : [null,null,null];
  const expires = data.seconds == null ? null : now() + positive(data.seconds, 3650 * day);
  const max = data.max == null ? null : positive(data.max);
  const token = random();
  const id = uuid();
  const saved=await run(c, 'INSERT INTO shares(id,file_id,token_hash,password_hash,salt,iterations,expires_at,max_downloads,created_at)' +
    ' SELECT ?,id,?,?,?,?,?,?,? FROM files WHERE id=? AND deleted_at IS NULL',
    id, await hash(token), ...pw, expires, max, now(), file);
  found(saved.meta.changes);
  return { id, path: '/s/' + token };
}
export async function list(c) {
  return json(await all(c, 'SELECT s.id,f.name,s.expires_at,s.downloads,s.max_downloads,s.revoked,' +
    's.password_hash IS NOT NULL AS protected FROM shares s JOIN files f ON s.file_id=f.id ORDER BY s.created_at DESC'));
}
export async function revoke(c, id) {
  found((await run(c, 'UPDATE shares SET revoked=1 WHERE id=?', id)).meta.changes);
  return json();
}
export async function resolve(c, token) {
  const row = found(await one(c, 'SELECT s.*,f.name,f.original_name,f.object_key,f.size,f.mime,f.deleted_at ' +
    'FROM shares s JOIN files f ON f.id=s.file_id WHERE s.token_hash=?', await hash(token)), '分享链接不存在');
  check(!row.revoked, 410, '分享已撤销');
  check(row.deleted_at == null, 410, '文件已移入回收站');
  check(row.expires_at == null || row.expires_at > now(), 410, '分享已过期');
  check(row.max_downloads == null || row.downloads < row.max_downloads, 410, '下载次数已用完');
  return row;
}
// 使用原生表单提交以支持浏览器流式下载。文件只来自令牌关联的外键。
export async function download(c, token) {
  const row = await resolve(c, token);
  const content = await limitedBody(c.req, 4 * 1024);
  if (row.password_hash) {
    const key = await limit(c, 'share:' + row.id + ':' + ip(c), 5, 600);
    const form = await content.formData().catch(() => null);
    check(await matches(form?.get('password'), row), 403, '分享密码不正确');
    await run(c, 'DELETE FROM rate_limits WHERE scope_hash=?', key);
  }
  const response = await stream(c, row, false, false);
  const result = await run(c, 'UPDATE shares SET downloads=downloads+1 WHERE id=? AND revoked=0' +
    ' AND (expires_at IS NULL OR expires_at>?) AND (max_downloads IS NULL OR downloads<max_downloads)' +
    ' AND EXISTS(SELECT 1 FROM files WHERE id=shares.file_id AND deleted_at IS NULL)', row.id, now());
  if (!result.meta.changes) {
    await response.body?.cancel();
    await resolve(c, token);
    check(false, 410, '分享已失效');
  }
  return response;
}
