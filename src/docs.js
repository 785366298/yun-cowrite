import { all, body, check, found, hash, ip, json, limit, now, one, random, readBytes, run, sql, uuid } from './core.js';

export const MAX_BODY = 512 * 1024;
const MAX_DOCS = 200;

export async function bigBody(c) {
  const data = await readBytes(c.req, MAX_BODY + 64 * 1024);
  const parsed = JSON.parse(new TextDecoder().decode(data) || '{}');
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  return parsed;
}
const cleanTitle = t => {
  check(typeof t === 'string' && t.trim() && t.trim().length <= 120, 400, '标题为空或过长');
  return t.trim();
};
const cleanBody = b => {
  check(typeof b === 'string', 400, '正文须为文本');
  check(new TextEncoder().encode(b).length <= MAX_BODY, 413, '文档超过 512 KiB 上限');
  return b;
};
const cleanName = n => {
  const name = typeof n === 'string' ? n.trim().slice(0, 32) : '';
  return name && !/[\x00-\x1f\x7f]/.test(name) ? name : '访客';
};
const cleanCursor = v => Number.isSafeInteger(v) && v >= 0 && v <= MAX_BODY ? v : null;

// 三方行合并：base 为共同祖先，mine/theirs 各自改动；重叠改动两边都保留，不丢字。
function diffHunks(base, other) {
  const n = base.length, m = other.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = base[i] === other[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const hunks = []; let i = 0, j = 0, cur = null;
  const flush = () => { if (cur) { hunks.push(cur); cur = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === other[j]) { flush(); i++; j++; }
    else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      if (!cur) cur = { start: i, end: i, lines: [] };
      cur.lines.push(other[j++]);
    } else {
      if (!cur) cur = { start: i, end: i, lines: [] };
      cur.end = ++i;
    }
  }
  flush(); return hunks;
}
export function merge3(baseText, mineText, theirsText) {
  if (mineText === theirsText) return mineText;
  if (mineText === baseText) return theirsText;
  if (theirsText === baseText) return mineText;
  // 小文档按字符合并（同行同时打字也不重复整行），大文档按行合并防超时
  const unit = baseText.length <= 20000 ? '' : '\n';
  const base = baseText.split(unit);
  const a = diffHunks(base, mineText.split(unit));
  const b = diffHunks(base, theirsText.split(unit));
  const out = []; let pos = 0, ai = 0, bi = 0;
  while (ai < a.length || bi < b.length) {
    const next = Math.min(a[ai]?.start ?? Infinity, b[bi]?.start ?? Infinity);
    while (pos < next) out.push(base[pos++]);
    let end = next; const groupA = [], groupB = [];
    let grew = true;
    while (grew) {
      grew = false;
      while (ai < a.length && a[ai].start <= end) { end = Math.max(end, a[ai].end); groupA.push(a[ai++]); grew = true; }
      while (bi < b.length && b[bi].start <= end) { end = Math.max(end, b[bi].end); groupB.push(b[bi++]); grew = true; }
    }
    const render = group => {
      const lines = []; let p = next;
      for (const h of group) { while (p < h.start) lines.push(base[p++]); lines.push(...h.lines); p = h.end; }
      while (p < end) lines.push(base[p++]);
      return lines;
    };
    const ra = render(groupA), rb = render(groupB);
    if (!groupB.length) out.push(...ra);
    else if (!groupA.length) out.push(...rb);
    else if (ra.join(unit) === rb.join(unit)) out.push(...ra);
    else out.push(...rb, ...ra);
    pos = end;
  }
  while (pos < base.length) out.push(base[pos++]);
  return out.join(unit);
}

async function presence(c, docId, name, cursor) {
  await run(c, `INSERT INTO doc_presence(doc_id,name,seen_at,cursor) VALUES(?,?,?,?)
    ON CONFLICT(doc_id,name) DO UPDATE SET seen_at=excluded.seen_at,
      cursor=COALESCE(excluded.cursor, doc_presence.cursor)`, docId, name, now(), cursor);
}
async function detail(c, doc, name, cursor, mode) {
  if (name) await presence(c, doc.id, name, cursor ?? null);
  const people = await all(c, 'SELECT name,cursor FROM doc_presence WHERE doc_id=? AND seen_at>=? ORDER BY seen_at DESC',
    doc.id, now() - 30);
  const edits = await all(c, `SELECT version,editor,created_at,(body IS NOT NULL) AS snap
    FROM doc_edits WHERE doc_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50`, doc.id);
  const shares = await all(c, `SELECT mode,expires_at FROM doc_shares
    WHERE doc_id=? AND revoked=0 AND (expires_at IS NULL OR expires_at>?)`, doc.id, now());
  return { id: doc.id, title: doc.title, body: doc.body, version: doc.version,
    createdBy: doc.created_by, createdAt: doc.created_at, updatedBy: doc.updated_by,
    updatedAt: doc.updated_at, editors: people.map(e => e.name),
    participants: people.map(e => ({ name: e.name, cursor: e.cursor })),
    edits, shared: shares.length > 0,
    shareModes: shares.map(s => ({ mode: s.mode, expiresAt: s.expires_at })),
    ...(mode ? { mode } : {}) };
}
const live = async (c, id) => found(await one(c, 'SELECT * FROM docs WHERE id=? AND deleted_at IS NULL', id), '文档不存在或已删除');

async function save(c, doc, data, editor) {
  check(Number.isSafeInteger(data.baseVersion), 400, '缺少版本号');
  let title = data.title === undefined ? doc.title : cleanTitle(data.title);
  let text = cleanBody(data.body ?? doc.body);
  let baseVersion = data.baseVersion;
  if (baseVersion !== doc.version) {
    if (typeof data.baseBody === 'string' && data.baseBody.length <= MAX_BODY) {
      text = cleanBody(merge3(data.baseBody, text, doc.body));
      if (data.baseTitle !== undefined && title === data.baseTitle) title = doc.title;
      baseVersion = doc.version;
    } else {
      return json({ error: '他人已修改，内容未覆盖', current: await detail(c, doc) }, 409);
    }
  }
  const time = now();
  const result = await run(c, `UPDATE docs SET title=?,body=?,version=version+1,updated_by=?,updated_at=?
    WHERE id=? AND version=? AND deleted_at IS NULL`, title, text, editor, time, doc.id, baseVersion);
  if (!result.meta.changes) {
    const current = await live(c, doc.id);
    return json({ error: '他人已修改，内容未覆盖', current: await detail(c, current) }, 409);
  }
  await run(c, 'INSERT INTO doc_edits(id,doc_id,version,editor,created_at,title,body) VALUES(?,?,?,?,?,?,?)',
    uuid(), doc.id, baseVersion + 1, editor, time, title, text);
  await presence(c, doc.id, editor, cleanCursor(data.cursor));
  return json({ version: baseVersion + 1, updatedBy: editor, updatedAt: time, body: text, title });
}

export async function list(c) {
  const docs = await all(c, `SELECT id,title,version,created_by,created_at,updated_by,updated_at,deleted_at
    FROM docs ORDER BY updated_at DESC LIMIT ?`, MAX_DOCS);
  return json({ docs: docs.filter(d => !d.deleted_at),
    trash: c.user.role === 'admin' ? docs.filter(d => d.deleted_at) : [] });
}
export async function create(c) {
  await limit(c, 'doc-create:' + c.user.id, 20, 3600);
  const count = await one(c, 'SELECT COUNT(*) AS n FROM docs WHERE deleted_at IS NULL');
  check(count.n < MAX_DOCS, 413, '文档数量已达上限');
  const data = c.req.body ? await bigBody(c) : {};
  const id = uuid(), time = now();
  const title = data.title ? cleanTitle(data.title) : '未命名文档';
  const text = data.body === undefined ? '' : cleanBody(data.body);
  await c.env.DB.batch([
    sql(c, 'INSERT INTO docs(id,title,body,version,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      id, title, text, 1, c.user.username, time, c.user.username, time),
    sql(c, 'INSERT INTO doc_edits(id,doc_id,version,editor,created_at,title,body) VALUES(?,?,?,?,?,?,?)',
      uuid(), id, 1, c.user.username, time, title, text)
  ]);
  return json({ id, title, version: 1 });
}
// 主页默认打开「上次那篇」：登录用户取最近编辑的一篇（含匿名文档），没有则 null，前端新建空白。
export async function latest(c) {
  const doc = await one(c, `SELECT id,title,updated_by,updated_at FROM docs
    WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1`);
  return json({ doc: doc || null });
}
export async function createAnon(c) {
  await limit(c, 'doc-anon:' + ip(c), 10, 3600);
  const count = await one(c, 'SELECT COUNT(*) AS n FROM docs WHERE deleted_at IS NULL');
  check(count.n < MAX_DOCS, 413, '文档数量已达上限');
  const data = c.req.body ? await bigBody(c) : {};
  const title = data.title ? cleanTitle(data.title) : '未命名文档';
  const text = data.body === undefined ? '' : cleanBody(data.body);
  const id = uuid(), time = now(), token = random(32);
  await c.env.DB.batch([
    sql(c, 'INSERT INTO docs(id,title,body,version,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      id, title, text, 1, '匿名', time, '匿名', time),
    sql(c, 'INSERT INTO doc_edits(id,doc_id,version,editor,created_at,title,body) VALUES(?,?,?,?,?,?,?)',
      uuid(), id, 1, '匿名', time, title, text),
    sql(c, 'INSERT INTO doc_shares(id,doc_id,token_hash,created_at,mode,expires_at) VALUES(?,?,?,?,?,?)',
      uuid(), id, await hash(token), time, 'edit', null)
  ]);
  return json({ path: '/d/' + token });
}
export async function get(c, id) {
  const cursor = cleanCursor(Number(c.url.searchParams.get('cursor')));
  return json(await detail(c, await live(c, id), c.user.username, cursor));
}
export async function put(c, id) {
  await limit(c, 'doc-save:' + c.user.id, 240, 60);
  return save(c, await live(c, id), await bigBody(c), c.user.username);
}
export async function remove(c, id) {
  found((await run(c, 'UPDATE docs SET deleted_at=? WHERE id=? AND deleted_at IS NULL', now(), id)).meta.changes);
  await run(c, 'UPDATE doc_shares SET revoked=1 WHERE doc_id=?', id);
  return json();
}
export async function restore(c, id) {
  found((await run(c, 'UPDATE docs SET deleted_at=NULL WHERE id=? AND deleted_at IS NOT NULL', id)).meta.changes);
  return json();
}
export async function historyGet(c, id, version) {
  const doc = await live(c, id);
  const row = found(await one(c, `SELECT version,editor,created_at,title,body FROM doc_edits
    WHERE doc_id=? AND version=? AND body IS NOT NULL ORDER BY created_at DESC LIMIT 1`, doc.id, Number(version)),
    '该版本没有保存快照');
  return json(row);
}
export async function historyRestore(c, id) {
  const doc = await live(c, id);
  const data = await body(c);
  const row = found(await one(c, `SELECT title,body FROM doc_edits
    WHERE doc_id=? AND version=? AND body IS NOT NULL ORDER BY created_at DESC LIMIT 1`, doc.id, Number(data.version)),
    '该版本没有保存快照');
  return save(c, doc, { title: row.title || doc.title, body: row.body, baseVersion: doc.version }, c.user.username);
}
async function makeShare(c, id, data) {
  const mode = data.mode === 'read' ? 'read' : 'edit';
  const days = Number(data.days);
  const expires = Number.isFinite(days) && days > 0 ? now() + Math.min(days, 3650) * 86400 : null;
  const token = random(32);
  // 同模式换新：旧链接立即失效；不设有效期则长期有效，不做自动过期。
  await c.env.DB.batch([
    sql(c, 'UPDATE doc_shares SET revoked=1 WHERE doc_id=? AND revoked=0 AND mode=?', id, mode),
    sql(c, 'INSERT INTO doc_shares(id,doc_id,token_hash,created_at,mode,expires_at) VALUES(?,?,?,?,?,?)',
      uuid(), id, await hash(token), now(), mode, expires)
  ]);
  return json({ path: '/d/' + token, mode, expiresAt: expires });
}
export async function share(c, id) {
  await live(c, id);
  return makeShare(c, id, c.req.body ? await body(c) : {});
}
export async function unshare(c, id) {
  await live(c, id);
  await run(c, 'UPDATE doc_shares SET revoked=1 WHERE doc_id=? AND revoked=0', id);
  return json();
}
function exportDoc(doc) {
  const name = doc.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || '文档';
  return new Response(doc.body, {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}.md` }
  });
}
export async function download(c, id) { return exportDoc(await live(c, id)); }

async function sharedDoc(c, token) {
  const row = await one(c, `SELECT d.*, s.mode AS share_mode, s.expires_at AS share_expires
    FROM doc_shares s JOIN docs d ON d.id=s.doc_id
    WHERE s.token_hash=? AND s.revoked=0 AND d.deleted_at IS NULL`, await hash(token));
  found(row, '分享链接不存在或已关闭');
  check(!row.share_expires || row.share_expires > now(), 404, '分享链接已过期');
  return row;
}
export async function guestGet(c, token) {
  await limit(c, 'doc-guest-get:' + ip(c), 300, 60);
  const doc = await sharedDoc(c, token);
  const name = cleanName(c.url.searchParams.get('name'));
  const cursor = cleanCursor(Number(c.url.searchParams.get('cursor')));
  return json(await detail(c, doc, name, cursor, doc.share_mode));
}
export async function guestPut(c, token) {
  await limit(c, 'doc-guest:' + ip(c), 240, 60);
  const doc = await sharedDoc(c, token);
  check(doc.share_mode === 'edit', 403, '只读链接不能修改');
  const data = await bigBody(c);
  return save(c, doc, data, cleanName(data.nickname));
}
export async function guestDownload(c, token) { return exportDoc(await sharedDoc(c, token)); }

// 匿名文档的编辑链接持有者也能管分享与历史；只读链接一律拒绝（接口层校验，不靠前端隐藏）。
async function editableShared(c, token) {
  const doc = await sharedDoc(c, token);
  check(doc.share_mode === 'edit', 403, '只读链接不能修改');
  return doc;
}
export async function guestShare(c, token) {
  await limit(c, 'doc-guest-share:' + ip(c), 30, 3600);
  const doc = await editableShared(c, token);
  return makeShare(c, doc.id, c.req.body ? await body(c) : {});
}
export async function guestUnshare(c, token) {
  const doc = await editableShared(c, token);
  // 访客只关只读链接；关全部会把自己也锁在门外，那是管理员/登录用户的操作。
  await run(c, "UPDATE doc_shares SET revoked=1 WHERE doc_id=? AND revoked=0 AND mode='read'", doc.id);
  return json();
}
export async function guestHistoryGet(c, token, version) {
  const doc = await editableShared(c, token);
  const row = found(await one(c, `SELECT version,editor,created_at,title,body FROM doc_edits
    WHERE doc_id=? AND version=? AND body IS NOT NULL ORDER BY created_at DESC LIMIT 1`, doc.id, Number(version)),
    '该版本没有保存快照');
  return json(row);
}
export async function guestHistoryRestore(c, token) {
  const doc = await editableShared(c, token);
  const data = await body(c);
  const row = found(await one(c, `SELECT title,body FROM doc_edits
    WHERE doc_id=? AND version=? AND body IS NOT NULL ORDER BY created_at DESC LIMIT 1`, doc.id, Number(data.version)),
    '该版本没有保存快照');
  return save(c, doc, { title: row.title || doc.title, body: row.body, baseVersion: doc.version },
    cleanName(data.nickname));
}

export async function museList(c) {
  const docs = await all(c, `SELECT id,title,version,updated_by,updated_at FROM docs
    WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`, MAX_DOCS);
  return { docs };
}
export async function museGet(c, id) { return detail(c, await live(c, id), 'Muse'); }
export async function musePut(c, id, data) {
  const doc = await live(c, id);
  const result = await save(c, doc, data, 'Muse');
  const parsed = await result.json();
  check(result.status === 200, result.status, parsed.error || '保存失败');
  return parsed;
}
