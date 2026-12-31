import { timingSafeEqual } from 'node:crypto';
import { all, body, bytes, check, day, digest, found, hash, hex, ip, json, limit, now, one,
  random, run, sql, turnstile, uuid, positive } from './core.js';

// Workers WebCrypto 支持的 PBKDF2 迭代上限。每条记录保存迭代次数以便升级。
const ITERATIONS = 100000;
const LIFE = 7 * day;
const COOKIE = '__Host-qiyun';
const cookie = (value, age) => `${COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;

export async function password(value, salt = random(16), iterations = ITERATIONS) {
  check(typeof value === 'string' && value.length >= 8 && value.length <= 128,
    400, '密码长度须为 8 至 128 个字符');
  const key = await crypto.subtle.importKey('raw', bytes(value), 'PBKDF2', false, ['deriveBits']);
  const result = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: bytes(salt), iterations
  }, key, 256);
  return [hex(result), salt, iterations];
}
export async function matches(value, row) {
  const valid = typeof value === 'string' && value.length >= 8 && value.length <= 128;
  const [attempt] = await password(valid ? value : random(), row?.salt, row?.iterations);
  return !!(valid && row && timingSafeEqual(bytes(attempt), bytes(row.password_hash)));
}
export async function current(c) {
  const raw = (c.req.headers.get('cookie') || '').match(/(?:^|;\s*)__Host-qiyun=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!raw) return null;
  c.session = await hash(raw);
  return one(c, `SELECT u.id,u.username,u.role FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE s.token_hash=? AND s.expires_at>? AND u.disabled=0`, c.session, now());
}
export async function setupOpen(c) {
  return !!c.env.SETUP_TOKEN && !(await one(c, "SELECT id FROM users WHERE role='admin'"));
}
function username(value) {
  check(typeof value === 'string' && /^[\p{Script=Han}a-zA-Z0-9_-]{2,32}$/u.test(value.trim()),
    400, '用户名须为 2 至 32 个汉字、字母、数字、下划线或短横线');
  return value.trim();
}
export async function setup(c) {
  check(await setupOpen(c), 403, '首次设置已关闭');
  await limit(c, 'setup:' + ip(c), 8, 600);
  const data = await body(c);
  check(typeof data.token === 'string' && timingSafeEqual(await digest(data.token), await digest(c.env.SETUP_TOKEN)),
    403, '设置令牌无效');
  const result = await run(c, `INSERT INTO users(id,username,role,password_hash,salt,iterations,created_at)
    SELECT ?,?,'admin',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM users WHERE role='admin')`,
    uuid(), username(data.username), ...await password(data.password), now());
  check(result.meta.changes, 403, '首次设置已关闭');
  return json();
}
export async function register(c) {
  const data = await body(c);
  await limit(c, 'register:' + ip(c), 20, 600);
  await turnstile(c, data.challenge);
  const name = username(data.username);
  check(typeof data.invite === 'string', 400, '请输入邀请码');
  const token = await hash(data.invite.trim());
  const id = uuid();
  const pw = await password(data.password);
  const time = now();
  // D1 batch 为事务。用户名冲突、并发重复使用均不会消耗另一个码。
  const [created] = await c.env.DB.batch([
    sql(c, `INSERT INTO users(id,username,role,password_hash,salt,iterations,created_at)
      SELECT ?,?,'member',?,?,?,? FROM invites WHERE token_hash=? AND revoked=0
      AND used_by IS NULL AND expires_at>?`, id, name, ...pw, time, token, time),
    sql(c, `UPDATE invites SET used_by=? WHERE token_hash=? AND EXISTS(SELECT 1 FROM users WHERE id=?)`,
      id, token, id)
  ]);
  check(created.meta.changes, 400, '邀请码无效、已使用、已作废或已过期');
  return json();
}
export async function login(c) {
  const data = await body(c);
  const name = username(data.username);
  const key = await limit(c, 'login:' + name.toLowerCase() + ':' + ip(c), 5, 600);
  const row = await one(c, 'SELECT * FROM users WHERE username=?', name);
  check(await matches(data.password, row) && !row.disabled, 401, '用户名或密码不正确，或账号已停用');
  const token = random();
  const [result] = await c.env.DB.batch([
    sql(c, `INSERT INTO sessions SELECT ?,id,?,? FROM users WHERE id=? AND disabled=0 AND password_hash=?`,
      uuid(), await hash(token), now() + LIFE, row.id, row.password_hash),
    sql(c, 'DELETE FROM rate_limits WHERE scope_hash=?', key)
  ]);
  check(result.meta.changes, 401, '账号状态已变化，请重新登录');
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(token, LIFE) });
}
export async function logout(c) {
  if (c.session) await run(c, 'DELETE FROM sessions WHERE token_hash=?', c.session);
  return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
}

export async function invite(c) {
  const { seconds = 7 * day } = await body(c);
  const code = random(18);
  const id = uuid();
  const expires = now() + positive(seconds, 365 * day);
  await run(c, 'INSERT INTO invites(id,token_hash,created_at,expires_at) VALUES(?,?,?,?)',
    id, await hash(code), now(), expires);
  return json({ id, code, expires });
}
export async function revokeInvite(c, id) {
  found((await run(c, 'UPDATE invites SET revoked=1 WHERE id=? AND used_by IS NULL AND revoked=0', id)).meta.changes);
  return json();
}
export async function member(c, id) {
  const data = await body(c);
  let update;
  if (typeof data.disabled === 'boolean') {
    update = sql(c, "UPDATE users SET disabled=? WHERE id=? AND role='member'", +data.disabled, id);
  } else {
    update = sql(c, `UPDATE users SET password_hash=?,salt=?,iterations=? WHERE id=? AND role='member'`,
      ...await password(data.password), id);
  }
  const [result] = await c.env.DB.batch([update,
    sql(c, "DELETE FROM sessions WHERE user_id=? AND EXISTS(SELECT 1 FROM users WHERE id=? AND role='member')", id, id)]);
  found(result.meta.changes);
  return json();
}
export async function people(c) {
  const users = await all(c, `SELECT u.id,u.username,u.disabled,COALESCE(SUM(a.size),0) AS used
    FROM users u LEFT JOIN attachments a ON u.id=a.user_id
    WHERE u.role='member' GROUP BY u.id ORDER BY u.created_at DESC`);
  const invites = await all(c, `SELECT i.id,i.expires_at,i.revoked,u.username AS used_by
    FROM invites i LEFT JOIN users u ON i.used_by=u.id ORDER BY i.created_at DESC,i.rowid DESC`);
  return json({ users, invites });
}
