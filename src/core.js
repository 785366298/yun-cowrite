export const now = () => Math.floor(Date.now() / 1000);
export const uuid = () => crypto.randomUUID();
export const MiB = 1024 ** 2;
export const PART = 8 * MiB;
export const day = 86400;
export const isLocal = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
export const bypass = c => isLocal(c.url) && c.env.TURNSTILE_BYPASS === '1';

export class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function check(ok, status = 400, message = '请检查填写的内容') {
  if (!ok) throw new Problem(status, message);
}
export function found(value, message = '内容不存在或已删除') {
  check(value, 404, message);
  return value;
}
export const json = (value = { ok: true }, status = 200, headers) =>
  Response.json(value, { status, headers });
export function positive(value, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value > 0 && value <= max);
  return value;
}
export function filename(name) {
  check(typeof name === 'string' && name.trim() && name.length <= 180 &&
    !/[\/\\\x00-\x1f\x7f-\x9f\u2028-\u2029\u202a-\u202e\u2066-\u2069]/u.test(name) &&
    !/^(?:\.{1,2}$|[a-z]:)/i.test(name.trim()), 400, '名称为空、过长或包含不允许的字符');
  return name.trim();
}
// 上传必须有明确的字节数，不能同时声明分块传输。
export function uploadLength(req, missingStatus = 411) {
  const value = req.headers.get('content-length');
  check(/^\d+$/.test(value) && !req.headers.has('transfer-encoding'), missingStatus, '需要明确的上传长度');
  return Number(value);
}

// 上传按已通过上限检查的计划长度分配。小型 JSON 和分享表单只要求不超过上限。
export async function readBytes(req, limit, { exact = false, overflowStatus = 413 } = {}) {
  let reader;
  try {
    reader = req.body?.getReader();
    if (!exact) {
      const declared = req.headers.get('content-length');
      if (declared !== null) check(Number(declared) <= limit, 413, '请求过大');
    }
    const buffer = new Uint8Array(reader ? limit : 0);
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value.byteLength <= limit - size, overflowStatus, overflowStatus === 413 ? '请求过大' : '上传长度不符');
      buffer.set(value, size);
      size += value.byteLength;
    }
    // 即使已收足计划字节也要读到流结束，防止下一块还有数据。
    check(!exact || size === limit, 400, '上传长度不符');
    return buffer.subarray(0, size);
  } catch (err) {
    // 底层取消可能延迟或失败，不能阻塞或覆盖原错误。
    reader?.cancel().catch(() => {});
    if (err instanceof Problem) throw err;
    throw new Problem(400, '无法读取请求内容');
  } finally {
    reader?.releaseLock();
  }
}
export async function limitedBody(req, limit, options) {
  const data = await readBytes(req, limit, options);
  if (!req.body) return new Response(null);
  // 保留表单的编码和 multipart 边界，不转发客户端声明的长度。
  return new Response(data, {
    headers: { 'Content-Type': req.headers.get('content-type') || '' }
  });
}
export async function body(c) {
  const content = await limitedBody(c.req, 32 * 1024);
  const data = await content.json().catch(() => null);
  check(data && typeof data === 'object' && !Array.isArray(data));
  return data;
}
export const sql = (c, query, ...params) => c.env.DB.prepare(query).bind(...params);
export const one = (c, ...args) => sql(c, ...args).first();
export const all = async (c, ...args) => (await sql(c, ...args).all()).results;
export const run = (c, ...args) => sql(c, ...args).run();

export const hex = buf => Array.from(new Uint8Array(buf), v => v.toString(16).padStart(2, '0')).join('');
export const random = (length = 32) => hex(crypto.getRandomValues(new Uint8Array(length)));
export const bytes = s => new TextEncoder().encode(s);
export const digest = s => crypto.subtle.digest('SHA-256', bytes(s));
export const hash = async s => hex(await digest(s));

export async function limit(c, scope, max, seconds, amount = 1) {
  const key = await hash(scope);
  const time = now();
  const row = await one(c, `INSERT INTO rate_limits(id,scope_hash,hits,expires_at)
    VALUES(?,?,?,?) ON CONFLICT(scope_hash) DO UPDATE SET
    hits=CASE WHEN expires_at<=? THEN excluded.hits ELSE hits+excluded.hits END,
    expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END
    RETURNING hits`, uuid(), key, amount, time + seconds, time, time);
  check(row.hits <= max, 429, '操作过于频繁，请稍后再试');
  return key;
}
export const ip = c => c.req.headers.get('cf-connecting-ip') || 'local';
export async function turnstile(c, token) {
  // 用户 2026-12-31 拍板取消真人验证，限频防刷保留。
  return;
}
