import { inProcess } from './local.mjs';
import { readFileSync } from 'node:fs';

const vars = { SETUP_TOKEN: 'fictional-setup-token-docs' };
const server = inProcess(vars, true);
const { origin, send } = server;
const fake = 'Fictional-Only-D9!';
let passed = 0, failed = 0;
const check = (ok, label) => { if (!ok) throw Error(label); };
async function scenario(name, fn) {
  try { await fn(); passed++; console.log('PASS ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + '：' + e.message); }
}
async function req(path, { method = 'GET', cookie, data, expect = 200, headers = {} } = {}) {
  const h = new Headers(headers);
  if (cookie) h.set('cookie', cookie);
  if (method !== 'GET') { h.set('origin', origin); h.set('x-qiyun', '1'); }
  if (data && Object.getPrototypeOf(data) === Object.prototype) {
    data = JSON.stringify(data); h.set('content-type', 'application/json');
  }
  const res = await send(origin + path, { method, headers: h, body: data, redirect: 'manual' });
  check(res.status === expect, `HTTP ${res.status} 期望 ${expect} ${path}`);
  return res;
}
const api = async (path, method = 'GET', cookie, data, expect = 200) =>
  (await req('/api/' + path, { method, cookie, data, expect })).json();
let admin, member, docId, sharePath, museKey;

await scenario('建管理员、成员，游客看不到文档列表', async () => {
  await api('setup', 'POST', null, { username: '虚构站长', password: fake, token: vars.SETUP_TOKEN });
  admin = (await req('/api/login', { method: 'POST', data: { username: '虚构站长', password: fake } }))
    .headers.get('set-cookie').split(';')[0];
  const invite = await api('admin/invites', 'POST', admin, {});
  await api('register', 'POST', null, { username: '测试云朵', password: fake, invite: invite.code });
  member = (await req('/api/login', { method: 'POST', data: { username: '测试云朵', password: fake } }))
    .headers.get('set-cookie').split(';')[0];
  await api('docs', 'GET', null, undefined, 401);
  const page = await (await req('/board')).text();
  check(page.includes('新建匿名文档') && !page.includes('id="docs"'), '游客页应有匿名新建、无文档列表');
  check(page.includes('新建匿名文档'), '游客文档页应有匿名新建');
});

await scenario('建/改文档、版本与编辑标注', async () => {
  const created = await api('docs', 'POST', member, { title: '会议纪要' });
  docId = created.id;
  const saved = await api('docs/' + docId, 'PUT', member,
    { title: '会议纪要', body: '# 议题\n\n<script>alert(1)</script> **重点**', baseVersion: 1 });
  check(saved.version === 2 && saved.updatedBy === '测试云朵');
  const doc = await api('docs/' + docId, 'GET', admin);
  check(doc.body.includes('<script>') && doc.edits[0].editor === '测试云朵');
  const list = await api('docs', 'GET', member);
  check(list.docs.some(d => d.id === docId));
});

await scenario('并发冲突不覆盖，返回对方版本', async () => {
  await api('docs/' + docId, 'PUT', admin, { body: '管理员版', baseVersion: 2 });
  const conflict = await api('docs/' + docId, 'PUT', member, { body: '成员版', baseVersion: 2 }, 409);
  check(conflict.current.body === '管理员版' && conflict.current.version === 3);
  const doc = await api('docs/' + docId, 'GET', member);
  check(doc.body === '管理员版', '冲突时不得静默覆盖');
});

await scenario('分享链接免注册编辑、关闭/换新失效、访客不能删', async () => {
  sharePath = (await api('docs/' + docId + '/share', 'POST', member, {})).path;
  check(/^\/d\/[a-f0-9]{64}$/.test(sharePath));
  const token = sharePath.slice(3);
  const guest = await api('doc-share/' + token + '?name=小访客');
  check(guest.version === 3 && guest.editors.includes('小访客'));
  const saved = await api('doc-share/' + token, 'PUT', null,
    { body: '访客补充', baseVersion: 3, nickname: '小访客' });
  check(saved.updatedBy === '小访客');
  await req('/api/docs/' + docId, { method: 'DELETE', expect: 401 });
  await api('docs/' + docId + '/share', 'DELETE', member);
  await api('doc-share/' + token, 'GET', null, undefined, 404);
  const renewed = (await api('docs/' + docId + '/share', 'POST', member, {})).path;
  check(renewed !== sharePath);
  await api('doc-share/' + token, 'GET', null, undefined, 404);
  sharePath = renewed;
});

await scenario('导出 .md 与大小上限', async () => {
  const res = await req('/api/docs/' + docId + '/export', { cookie: member });
  check((await res.text()).includes('访客补充'));
  check(res.headers.get('content-disposition').includes('.md'));
  const doc = await api('docs/' + docId, 'GET', member);
  await api('docs/' + docId, 'PUT', member,
    { body: 'x'.repeat(512 * 1024 + 1), baseVersion: doc.version }, 413);
});

await scenario('Muse API 读写文档并标注 Muse', async () => {
  const gen = await api('admin/muse/token', 'POST', admin, {});
  museKey = gen.token || gen.key || gen.value;
  check(typeof museKey === 'string' && museKey.length > 10, '应返回一次性钥匙');
  const headers = { authorization: 'Bearer ' + museKey };
  const list = await (await req('/api/muse/docs', { headers })).json();
  check(list.docs.some(d => d.id === docId));
  const doc = await (await req('/api/muse/docs/' + docId, { headers })).json();
  const put = await (await req('/api/muse/docs/' + docId,
    { method: 'PUT', headers, data: { body: doc.body + '\n\nClaude 补充', baseVersion: doc.version } })).json();
  check(put.updatedBy === 'Muse');
  const after = await api('docs/' + docId, 'GET', admin);
  check(after.edits[0].editor === 'Muse' && after.body.includes('Claude 补充'));
  await req('/api/muse/docs', { headers: { authorization: 'Bearer wrong' }, expect: 401 });
});

await scenario('仅管理员删文档、回收站恢复、分享同时关闭', async () => {
  await api('docs/' + docId, 'DELETE', member, undefined, 403);
  await api('docs/' + docId, 'DELETE', admin);
  await api('docs/' + docId, 'GET', admin, undefined, 404);
  await api('doc-share/' + sharePath.slice(3), 'GET', null, undefined, 404);
  const list = await api('docs', 'GET', admin);
  check(list.trash.some(d => d.id === docId));
  await api('docs/' + docId + '/restore', 'POST', admin, {});
  check((await api('docs/' + docId, 'GET', member)).title === '会议纪要');
});

await scenario('Markdown 渲染转义原始 HTML（前端源码核查）', async () => {
  const app = readFileSync('public/app.js', 'utf8');
  check(app.includes("replaceAll('<','&lt;')"), '渲染前须转义');
  check(!app.includes('留言板'), '前端不应再有留言板');
  const home = await (await req('/', { cookie: admin })).text();
  check(home.includes('id="editor"') && home.includes('data-ref="home"') && !home.includes('最近文档'), '主页应直接是编辑器');
});

await scenario('只读链接能看不能改、接口层拒绝、编辑链接不受影响', async () => {
  sharePath = (await api('docs/' + docId + '/share', 'POST', member, { mode: 'edit' })).path;
  const read = await api('docs/' + docId + '/share', 'POST', member, { mode: 'read' });
  const rToken = read.path.slice(3);
  const view = await api('doc-share/' + rToken + '?name=读者');
  check(view.mode === 'read' && view.body.includes('Claude 补充'));
  await api('doc-share/' + rToken, 'PUT', null,
    { body: '偷改', baseVersion: view.version, nickname: '读者' }, 403);
  const edit = await api('doc-share/' + sharePath.slice(3) + '?name=小访客');
  check(edit.mode === 'edit', '生成只读链接不应关掉编辑链接');
  const page = await (await req(sharePath)).text();
  check(page.includes('noindex'), '分享页须 noindex');
  check(page.includes('id="driveBtn"') && page.includes('href="/login?next=/drive"') && !page.includes('href="/board"'), '分享页右上角网盘按钮未登录应跳登录、无文档列表入口');
});

await scenario('三方合并：同段冲突两边都留、异段自动合并', async () => {
  const doc = await api('docs/' + docId, 'GET', admin);
  const base = '第一行\n第二行\n第三行';
  const v = (await api('docs/' + docId, 'PUT', admin, { body: base, baseVersion: doc.version })).version;
  await api('docs/' + docId, 'PUT', admin, { body: '管理员改第一行\n第二行\n第三行', baseVersion: v });
  const merged = await api('docs/' + docId, 'PUT', member,
    { body: '第一行\n第二行\n成员改第三行', baseVersion: v, baseBody: base });
  check(merged.body.includes('管理员改第一行') && merged.body.includes('成员改第三行'), '异段合并丢字: ' + merged.body);
  const v2 = merged.version, base2 = merged.body;
  await api('docs/' + docId, 'PUT', admin, { body: base2.replace('第二行','管理员的第二行'), baseVersion: v2 });
  const clash = await api('docs/' + docId, 'PUT', member,
    { body: base2.replace('第二行','成员的第二行'), baseVersion: v2, baseBody: base2 });
  check(clash.body.includes('管理员') && clash.body.includes('成员') && clash.body.includes('第二行'), '同段冲突应两边都留: ' + clash.body);
});

await scenario('历史快照查看与恢复、导入新建、导出逐字一致', async () => {
  const doc = await api('docs/' + docId, 'GET', admin);
  const snap = doc.edits.find(e => e.snap);
  check(snap, '应有历史快照');
  const hist = await api('docs/' + docId + '/history/' + snap.version, 'GET', member);
  check(typeof hist.body === 'string' && hist.editor);
  const restored = await api('docs/' + docId + '/history-restore', 'POST', member, { version: snap.version });
  check(restored.body === hist.body && restored.version === doc.version + 1);
  const imported = await api('docs', 'POST', member, { title: '导入稿', body: '# 标题\n\n正文 **粗**' });
  const exp = await (await req('/api/docs/' + imported.id + '/export', { cookie: member })).text();
  check(exp === '# 标题\n\n正文 **粗**', '导出须与正文逐字一致');
});

await scenario('分享有效期过期失效、访客猜 ID 被拒', async () => {
  const short = await api('docs/' + docId + '/share', 'POST', member, { mode: 'read', days: 0.0000001 });
  await new Promise(r => setTimeout(r, 1200));
  await api('doc-share/' + short.path.slice(3), 'GET', null, undefined, 404);
  await api('docs/' + docId, 'GET', null, undefined, 401);
});

await scenario('匿名新建文档免登录共写', async () => {
  const anon = await api('docs/anon', 'POST', null, {});
  check(/^\/d\/[a-f0-9]{64}$/.test(anon.path));
  const token = anon.path.slice(3);
  const doc = await api('doc-share/' + token + '?name=路人');
  check(doc.mode === 'edit' && doc.createdBy === '匿名');
  const saved = await api('doc-share/' + token, 'PUT', null,
    { title: '匿名稿', body: '匿名写的第一行', baseVersion: doc.version, nickname: '路人' });
  check(saved.updatedBy === '路人');
  await api('docs', 'GET', null, undefined, 401);
});

await scenario('同行同时打字字符级合并，不重复整行', async () => {
  const doc = await api('docs/' + docId, 'GET', admin);
  const v = (await api('docs/' + docId, 'PUT', admin, { body: '你好世界', baseVersion: doc.version })).version;
  await api('docs/' + docId, 'PUT', admin, { body: '你好世界甲', baseVersion: v });
  const merged = await api('docs/' + docId, 'PUT', member,
    { body: '你好世界乙', baseVersion: v, baseBody: '你好世界' });
  check(merged.body.includes('甲') && merged.body.includes('乙') && merged.body.length === 6,
    '同行合并应两字都在且不重复: ' + merged.body);
});

server.close();
console.log(`合计 ${passed} PASS / ${failed} FAIL`);
process.exit(failed ? 1 : 0);
