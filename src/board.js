import { all, body, check, filename, found, json, limit, limitedBody, MiB, now, one, positive, run, sql, turnstile, uploadLength, uuid } from './core.js';
import { attachment, copy, detect, discard, guard, liveFile, objectKey, preflight, remove, risky, space, stream } from './storage.js';

const PAGE = 30;
const MAX_PAGE = 1000;
function checkAttachment(c, size) {
  check(Number.isSafeInteger(size) && size >= 0);
  check(c.user.role === 'admin' || size <= 20_000_000, 413, '成员单个附件不得超过 20 MB');
}
// 只返回能否接收这批内容。即使客户端跳过，也会在实际上传与入库时重查。
export async function checkUpload(c) {
  const { sizes } = await body(c);
  check(Array.isArray(sizes) && sizes.length > 0 && sizes.length <= 12, 400, '每次请选择 1 至 12 个文件');
  for (const size of sizes) checkAttachment(c, size);
  await preflight(c, sizes.reduce((sum,size) => sum+size,0));
  return json();
}
export async function list(c) {
  const page = positive(Number(c.url.searchParams.get('page') || 1), MAX_PAGE);
  const rows = await all(c, 'SELECT p.id,p.user_id,p.body,p.pinned,p.created_at,u.username,u.role,' +
    'p.parent_id,pu.username AS reply_to,substr(parent.body,1,60) AS quote FROM posts p ' +
    'JOIN users u ON p.user_id=u.id LEFT JOIN posts parent ON p.parent_id=parent.id ' +
    'LEFT JOIN users pu ON pu.id=parent.user_id ORDER BY p.pinned DESC,p.created_at DESC,p.rowid DESC LIMIT ? OFFSET ?',
    page === MAX_PAGE ? PAGE : PAGE + 1, (page-1)*PAGE);
  const posts = rows.slice(0,PAGE);
  const files = posts.length ? await all(c, 'SELECT id,post_id,original_name,size,mime FROM attachments WHERE post_id IN (' +
    posts.map(() => '?').join(',') + ') ORDER BY rowid', ...posts.map(p => p.id)) : [];
  for (const post of posts) post.attachments = files.filter(f => f.post_id === post.id);
  return json({ posts, more: rows.length > PAGE });
}
async function validate(c, text, parent, challenge, count) {
  await turnstile(c, challenge);
  check(typeof text === 'string' && text.length <= 3000 && (text.trim() || count), 400, '请填写留言或选择附件，文字最多 3000 字');
  if (parent) {
    check(typeof parent === 'string');
    found(await one(c, 'SELECT id FROM posts WHERE id=?', parent), '原留言已删除');
  }
  if (count) await limit(c, 'attachment:' + c.user.id, 20, 60, count);
}
async function publish(c, text, parent, files) {
  const uid = c.user.id;
  const id = uuid();
  const time = now();
  const size = files.reduce((sum, f) => sum + f.size, 0);
  const g = files.length ? guard(c, size) : { query: '', params: [] };
  // 附件仅在同一事务中的留言成功创建后才可见。
  const statements = [sql(c, 'INSERT INTO posts(id,user_id,parent_id,body,created_at) SELECT ?,?,?,?,?' + g.query,
    id, uid, parent || null, text.trim(), time, ...g.params)];
  for (const f of files) {
    statements.push(sql(c, 'INSERT INTO attachments(id,post_id,user_id,original_name,object_key,size,mime,created_at)' +
      ' SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM posts WHERE id=?)',
      uuid(), id, uid, f.name, f.key, f.size, f.mime, time, id));
  }
  const [result] = await c.env.DB.batch(statements);
  space(result.meta.changes);
  return json({ id });
}
export async function post(c) {
  await limit(c, 'post:' + c.user.id, 6, 60);
  const length = uploadLength(c.req, 413);
  check(length <= 32 * MiB, 413, '整条留言连同附件请控制在 32 MiB 以内');
  const content = await limitedBody(c.req, length, { exact: true });
  const form = await content.formData().catch(() => null);
  check(form, 400, '无法读取留言表单');
  const text = form.get('body') || '';
  const parent = form.get('parent');
  const uploads = form.getAll('files');
  check(uploads.length <= 12, 400, '每条留言最多 12 个附件');
  await validate(c, text, parent, form.get('challenge'), uploads.length);
  const files = [];
  let pictures = 0;
  let total = 0;
  for (const file of uploads) {
    check(typeof file !== 'string' && file.name);
    const name = filename(file.name);
    checkAttachment(c, file.size);
    const mime = detect(await file.slice(0,4096).arrayBuffer(), name, file.type);
    if (mime.startsWith('image/')) check(++pictures <= 9, 400, '每条留言最多 9 张图片');
    total += file.size;
    files.push({ name, size: file.size, mime, key: objectKey('board'), file });
  }
  if (files.length) await preflight(c, total);
  try {
    for (const f of files) await c.env.BUCKET.put(f.key, f.file);
    return await publish(c, text, parent, files);
  } catch (e) {
    await discard(c, files.map(f => f.key));
    throw e;
  }
}
export async function fromDrive(c, fileId) {
  await limit(c, 'post:' + c.user.id, 6, 60);
  const source = await liveFile(c, fileId);
  const data = await body(c);
  const text = data.body || '';
  await validate(c, text, null, data.challenge, 1);
  await preflight(c, source.size);
  const key = objectKey('board');
  try {
    await copy(c, source, key);
    return await publish(c, text, null, [{ key, name: source.name, size: source.size,
      mime: risky(source.name) ? 'application/octet-stream' : source.mime }]);
  } catch (e) {
    await discard(c, [key]);
    throw e;
  }
}
export async function file(c, id) {
  return stream(c, await attachment(c, id), c.url.searchParams.get('preview') === '1');
}
export async function pin(c, id) {
  const { pinned } = await body(c);
  check(typeof pinned === 'boolean');
  found((await run(c, 'UPDATE posts SET pinned=? WHERE id=?', +pinned, id)).meta.changes);
  return json();
}
export async function deletePost(c, id) {
  const post = found(await one(c, 'SELECT user_id FROM posts WHERE id=?', id));
  check(c.user.role === 'admin' || post.user_id === c.user.id, 403, '只能删除自己的留言');
  const objects = await all(c, 'SELECT object_key FROM attachments WHERE post_id=?', id);
  await remove(c, objects, sql(c, 'DELETE FROM posts WHERE id=?', id));
  return json();
}
export async function deleteAttachment(c, id) {
  const row = await attachment(c, id);
  await remove(c, [row], sql(c, 'DELETE FROM attachments WHERE id=?', id));
  return json();
}
