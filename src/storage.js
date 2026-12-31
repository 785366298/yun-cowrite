import { createHash } from 'node:crypto';
import { all, check, found, isLocal, MiB, now, one, run, sql, uuid } from './core.js';

// 费用阈值按十进制 GB / MB 计算，传输分片使用二进制 MiB。
const MAX = 8_000_000_000;
const WARNING = 7_500_000_000;
const MEMBER = 500_000_000;
const COPY_PART = 512 * MiB;
export function ceilings(c) {
  const localLimit = (key, limit) => {
    const n = Number(c.env[key]);
    return isLocal(c.url) && Number.isSafeInteger(n) && n > 0 ? Math.min(n, limit) : limit;
  };
  const maximum = localLimit('TEST_MAX_BYTES', MAX);
  return { maximum, warning: Math.min(maximum, localLimit('TEST_WARN_BYTES', WARNING)),
    perMember: localLimit('TEST_MEMBER_BYTES', MEMBER) };
}
export async function usage(c) {
  const { drive, board } = await one(c, 'SELECT * FROM storage_usage');
  return { drive, board, total: drive + board, ...ceilings(c) };
}
export function guard(c, size) {
  const { maximum, warning, perMember } = ceilings(c);
  const member = c.user?.role === 'member';
  // 同一 INSERT ... SELECT 内复核，避免并发请求依据同一份旧余额写入。
  return {
    query: ' FROM storage_usage WHERE drive+board < ? AND drive+board+? <= ?' +
      (member ? ' AND (SELECT COALESCE(SUM(size),0) FROM attachments WHERE user_id=?)+? <= ?' : ''),
    params: [member ? warning : maximum, size, maximum, ...(member ? [c.user.id, size, perMember] : [])]
  };
}
export const space = ok => check(ok, 413, '存储空间不足，已达容量或成员上传限制');
export async function preflight(c, size) {
  const g = guard(c, size);
  space(await one(c, 'SELECT 1' + g.query, ...g.params));
}
export const objectKey = area => area + '/' + uuid();
export async function findFolder(c, id) {
  if (id == null || id === '') return null;
  check(typeof id === 'string');
  return found(await one(c, 'SELECT id,name,parent_id FROM folders WHERE id=? AND deleted_at IS NULL', id), '文件夹不存在');
}
export const liveFile = async (c, id) =>
  found(await one(c, 'SELECT * FROM files WHERE id=? AND deleted_at IS NULL', id));
export const attachment = async (c, id) => found(await one(c,
  'SELECT a.* FROM attachments a JOIN posts p ON p.id=a.post_id WHERE a.id=?', id));
// 从私有对象流逐块计数、计算摘要，只保留类型识别所需的文件头。
export async function fingerprint(obj,size) {
  const digest=createHash('sha256');
  const prefix=new Uint8Array(Math.min(size,4096));
  let offset=0;
  const reader=obj.body?.getReader();
  try {
    check(obj.size===size,422,'实际文件长度不符');
    while (reader) {
      const {done,value}=await reader.read();
      if (done) break;
      check(offset+value.length<=size,422,'实际文件长度不符');
      if (offset<prefix.length) prefix.set(value.subarray(0,prefix.length-offset),offset);
      offset+=value.length;
      digest.update(value);
    }
    check(offset===size,422,'实际文件长度不符');
    return {sha256:digest.digest('hex'),prefix};
  } catch (err) {
    reader?.cancel().catch(()=>{});
    throw err;
  } finally { reader?.releaseLock(); }
}
export async function fileHash(c,row) {
  if (row.sha256) return row.sha256;
  const {sha256}=await fingerprint(found(await c.env.BUCKET.get(row.object_key)),row.size);
  found((await run(c,'UPDATE files SET sha256=? WHERE id=? AND object_key=? AND deleted_at IS NULL',
    sha256,row.id,row.object_key)).meta.changes);
  return sha256;
}

export async function saveFile(c, file) {
  const g = guard(c, file.size);
  const id = uuid();
  const result = await run(c, 'INSERT INTO files(id,folder_id,name,original_name,object_key,size,mime,created_at,sha256)' +
    ' SELECT ?,?,?,?,?,?,?,?,?' + g.query, id, file.folder || null, file.name, file.original || file.name,
    file.key, file.size, file.mime, now(), file.sha256 || null, ...g.params);
  space(result.meta.changes);
  return { id };
}

// 清理记录与删除元数据一起提交。存储服务短暂失败留给定时任务。
export async function sweep(c) {
  const rows = await all(c, 'SELECT id,object_key FROM garbage LIMIT 16');
  if (!rows.length) return;
  await c.env.BUCKET.delete(rows.map(r => r.object_key));
  await c.env.DB.batch(rows.map(r => sql(c, 'DELETE FROM garbage WHERE id=?', r.id)));
}
export async function discard(c, keys) {
  if (!keys.length) return;
  try { await c.env.BUCKET.delete(keys); }
  catch {
    await c.env.DB.batch(keys.map(key => sql(c, 'INSERT OR IGNORE INTO garbage VALUES(?,?,?)', uuid(), key, now())));
  }
}
export async function remove(c, rows, deletion) {
  const statements = rows.map(r => sql(c, 'INSERT OR IGNORE INTO garbage VALUES(?,?,?)', uuid(), r.object_key, now()));
  const result = await c.env.DB.batch([...statements, deletion]);
  found(result.at(-1).meta.changes);
  await sweep(c).catch(() => {});
}
export async function copy(c, source, key) {
  const bucket = c.env.BUCKET;
  if (bucket.copy) return bucket.copy(source.object_key,key,source.size);
  if (source.size <= COPY_PART) {
    const obj = found(await bucket.get(source.object_key));
    await bucket.put(key, obj.body);
    return;
  }
  const upload = await bucket.createMultipartUpload(key);
  try {
    const parts = [];
    for (let offset = 0; offset < source.size; offset += COPY_PART) {
      const length = Math.min(source.size - offset, COPY_PART);
      const obj = found(await bucket.get(source.object_key, { range: { offset, length } }));
      parts.push(await upload.uploadPart(parts.length + 1, obj.body));
    }
    await upload.complete(parts);
  } catch (e) {
    await upload.abort().catch(() => {});
    throw e;
  }
}

const binary = 'application/octet-stream';
const danger = /\.(?:svgz?|x?html?|xht|xml|mhtml?|js|mjs|css|xsl|php|shtml|pdf\.html)[. ]*$/i;
const images = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp' };
export const risky = name => danger.test(name);
export function detect(data, name, claimed = '') {
  const b = new Uint8Array(data);
  const starts = (...seq) => seq.every((v,i) => b[i] === v);
  const str = String.fromCharCode(...b.slice(0, 32));
  const ext = name.split('.').pop().toLowerCase();
  claimed = claimed.split(';')[0].toLowerCase();
  const expected = Object.hasOwn(images, ext) && images[ext];
  if (risky(name)) return binary;
  if (['image/svg+xml','text/html','application/xhtml+xml'].includes(claimed)) {
    check(!expected, 415, '图片类型不符');
    return binary;
  }
  let image;
  if (starts(137,80,78,71,13,10,26,10) && str.slice(12,16) === 'IHDR' && b.length >= 33) image = 'png';
  else if (starts(255,216,255) && b.length > 12) image = 'jpeg';
  else if (/^GIF8[79]a/.test(str) && b.length > 12) image = 'gif';
  else if (str.startsWith('RIFF') && str.slice(8,12) === 'WEBP' && str.slice(12,15) === 'VP8') image = 'webp';
  if (image || expected || claimed.startsWith('image/')) {
    check(image && (!expected || image === expected) &&
      (!claimed.startsWith('image/') || claimed === 'image/' + image), 415, '图片魔数与文件类型不符，或格式不支持');
    return 'image/' + image;
  }
  if (str.startsWith('%PDF-')) return 'application/pdf';
  if (str.slice(4,8) === 'ftyp') return ext === 'm4a' ? 'audio/mp4' : 'video/mp4';
  if (starts(26,69,223,163)) return 'video/webm';
  if (str.startsWith('OggS')) return ext === 'ogv' ? 'video/ogg' : 'audio/ogg';
  if (str.startsWith('RIFF') && str.slice(8,12) === 'WAVE') return 'audio/wav';
  if (str.startsWith('ID3') || (b[0] === 255 && (b[1] & 224) === 224)) return 'audio/mpeg';
  if (/^(txt|log|md|csv|json|ini|yaml|yml)$/.test(ext) && !b.includes(0)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: true });
      if (!/<(?:!doctype|html|svg|script|body|iframe|head)\b/i.test(text)) return 'text/plain';
    } catch { /* 不能作为 UTF-8 文本预览 */ }
  }
  return binary;
}
export async function inspect(c, key, size, name, type) {
  const obj = found(await c.env.BUCKET.get(key, size ? { range: { offset: 0, length: Math.min(4096,size) } } : {}));
  check(obj.size === size, 400, '文件长度不符');
  return detect(await obj.arrayBuffer(), name, type);
}
export function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2]) || !size) return null;
  const offset = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}
export async function stream(c, row, allowInline, allowRange = true) {
  const name = row.name || row.original_name;
  const inline = allowInline && !risky(name) && !risky(row.original_name) && row.mime !== binary;
  const size = row.size;
  const h = new Headers({
    'Accept-Ranges': allowRange ? 'bytes' : 'none',
    'Content-Type': inline ? row.mime + (row.mime === 'text/plain' ? '; charset=utf-8' : '') : binary,
    'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" +
      encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16)),
    'Content-Security-Policy': inline && row.mime === 'application/pdf'
      ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox; frame-ancestors 'self'"
  });
  const raw = allowRange && c.req.headers.get('range');
  const range = raw && rangeOf(raw, size);
  if (raw && !range) {
    h.set('Content-Range', 'bytes */' + size);
    return new Response(null, { status: 416, headers: h });
  }
  if (range) h.set('Content-Range', 'bytes ' + range.offset + '-' + (range.offset + range.length - 1) + '/' + size);
  h.set('Content-Length', String(range ? range.length : size));
  const obj = found(await c.env.BUCKET.get(row.object_key, range ? { range } : {}));
  return new Response(obj.body, { status: range ? 206 : 200, headers: h });
}
