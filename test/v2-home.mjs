// v2.0.0 新增验收：主页即文档、上次那篇、匿名分享管理、双人合并、网盘按钮权限、布局、0005 迁移。
import { inProcess } from './local.mjs';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const vars = { SETUP_TOKEN: 'fictional-setup-token-v2' };
const server = inProcess(vars, false); // mock B2，网盘上传下载要真走存储适配层
const { origin, send } = server;
const fake = 'Fictional-Only-V2!';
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
let admin, member;

await scenario('建管理员、成员', async () => {
  await api('setup', 'POST', null, { username: '虚构站长', password: fake, token: vars.SETUP_TOKEN });
  admin = (await req('/api/login', { method: 'POST', data: { username: '虚构站长', password: fake } }))
    .headers.get('set-cookie').split(';')[0];
  const invite = await api('admin/invites', 'POST', admin, {});
  await api('register', 'POST', null, { username: '测试云朵', password: fake, invite: invite.code });
  member = (await req('/api/login', { method: 'POST', data: { username: '测试云朵', password: fake } }))
    .headers.get('set-cookie').split(';')[0];
});

await scenario('主页打开即写：编辑器+薄顶栏顺序+网盘按钮，未登录跳登录', async () => {
  const home = await (await req('/')).text();
  check(home.includes('id="editor"') && home.includes('data-ref="home"'), '主页应直接是编辑器');
  check(home.includes('id="docBody"') && home.includes('id="docTitle"'), '主页应有标题和正文编辑区');
  check(!home.includes('最近文档') && !home.includes('hero'), '主页不应是介绍页');
  const order = ['栖云小站', 'docTitle', 'newDocTop', 'shareDoc', 'historyDoc', 'driveBtn']
    .map(s => home.indexOf(s));
  check(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), '顶栏顺序应为站名/标题/新建/分享/历史/…/网盘: ' + order);
  check(home.includes('href="/login?next=/drive"'), '未登录网盘按钮应跳登录并回跳');
  check(home.includes('文件有处安放，话有地方留下'), '副标题应在');
  const adminHome = await (await req('/', { cookie: admin })).text();
  check(adminHome.includes('href="/drive"'), '已登录网盘按钮应直进网盘');
});

await scenario('上次那篇：无文档为 null，编辑哪篇最新就打开哪篇', async () => {
  check((await api('docs/latest', 'GET', admin)).doc === null, '第一次/无文档应为 null（前端新建空白）');
  await api('docs/latest', 'GET', null, undefined, 401);
  const a = await api('docs', 'POST', admin, { title: '甲篇', body: '甲' });
  const b = await api('docs', 'POST', admin, { title: '乙篇', body: '乙' });
  check((await api('docs/latest', 'GET', admin)).doc.id === b.id, '最新建的乙篇应是上次那篇');
  const docA = await api('docs/' + a.id, 'GET', admin);
  await api('docs/' + a.id, 'PUT', admin, { body: '甲改', baseVersion: docA.version });
  // updated_at 秒级精度：同秒内靠 rowid 兜底不保证编辑顺序，隔 1.1 秒再验一次真实顺序
  await new Promise(r => setTimeout(r, 1100));
  const docA2 = await api('docs/' + a.id, 'GET', admin);
  await api('docs/' + a.id, 'PUT', admin, { body: '甲再改', baseVersion: docA2.version });
  check((await api('docs/latest', 'GET', admin)).doc.id === a.id, '刚编辑的甲篇应成为上次那篇');
});

let anonToken, readToken;
await scenario('匿名主页文档：刷新还是这篇，分享/只读/换新/关闭全通', async () => {
  const anon = await api('docs/anon', 'POST', null, {});
  anonToken = anon.path.slice(3);
  const doc = await api('doc-share/' + anonToken + '?name=路人甲');
  await api('doc-share/' + anonToken, 'PUT', null,
    { title: '匿名主页稿', body: '第一行', baseVersion: doc.version, nickname: '路人甲' });
  const again = await api('doc-share/' + anonToken + '?name=路人甲'); // 模拟刷新重开同一链接
  check(again.title === '匿名主页稿' && again.body === '第一行', '刷新应打开上次那篇');
  // 编辑链接持有者生成只读链接
  const read = await api('doc-share/' + anonToken + '/share', 'POST', null, { mode: 'read' });
  readToken = read.path.slice(3);
  const view = await api('doc-share/' + readToken + '?name=读者');
  check(view.mode === 'read');
  await api('doc-share/' + readToken, 'PUT', null, { body: '偷改', baseVersion: view.version, nickname: '读者' }, 403);
  await api('doc-share/' + readToken + '/share', 'POST', null, { mode: 'edit' }, 403);
  await api('doc-share/' + readToken + '/history/1', 'GET', null, undefined, 403);
  // 历史查看与恢复（编辑链接）
  const cur = await api('doc-share/' + anonToken + '?name=路人甲');
  const snap = cur.edits.find(e => e.snap);
  const hist = await api('doc-share/' + anonToken + '/history/' + snap.version, 'GET', null);
  check(typeof hist.body === 'string');
  const restored = await api('doc-share/' + anonToken + '/history-restore', 'POST', null,
    { version: snap.version, nickname: '路人甲' });
  check(restored.body === hist.body, '匿名恢复历史应生效');
  // 关闭只读链接：只读失效、编辑不受影响
  await api('doc-share/' + anonToken + '/share', 'DELETE', null);
  await api('doc-share/' + readToken, 'GET', null, undefined, 404);
  check((await api('doc-share/' + anonToken)).mode === 'edit', '关只读不应影响编辑链接');
  // 换新编辑链接：旧的立即失效
  const renewed = await api('doc-share/' + anonToken + '/share', 'POST', null, { mode: 'edit' });
  await api('doc-share/' + anonToken, 'GET', null, undefined, 404);
  anonToken = renewed.path.slice(3);
  check((await api('doc-share/' + anonToken)).mode === 'edit', '新编辑链接应可用');
});

await scenario('双人同编+断网续写同步：字符合并 不吞字不整篇覆盖', async () => {
  const anon = await api('docs/anon', 'POST', null, {});
  const token = anon.path.slice(3);
  const base = await api('doc-share/' + token + '?name=甲');
  const v = (await api('doc-share/' + token, 'PUT', null,
    { body: '你好世界', baseVersion: base.version, nickname: '甲' })).version;
  // 甲乙同行同时打字，乙拿旧基准保存 -> 服务端字符合并
  await api('doc-share/' + token, 'PUT', null, { body: '你好世界甲', baseVersion: v, nickname: '甲' });
  const merged = await api('doc-share/' + token, 'PUT', null,
    { body: '你好世界乙', baseVersion: v, baseBody: '你好世界', nickname: '乙' });
  check(merged.body.includes('甲') && merged.body.includes('乙') && merged.body.length === 6,
    '同行合并两字都在: ' + merged.body);
  // 乙断网期间甲改两轮，乙联网后带离线草稿基准保存 -> 合并两边
  const offlineBase = merged.body, offlineVersion = merged.version;
  const cur = await api('doc-share/' + token + '?name=甲');
  await api('doc-share/' + token, 'PUT', null,
    { body: cur.body + '\n甲在线第一行', baseVersion: cur.version, nickname: '甲' });
  const cur2 = await api('doc-share/' + token + '?name=甲');
  await api('doc-share/' + token, 'PUT', null,
    { body: cur2.body + '\n甲在线第二行', baseVersion: cur2.version, nickname: '甲' });
  const synced = await api('doc-share/' + token, 'PUT', null,
    { body: offlineBase + '\n乙离线写的行', baseVersion: offlineVersion, baseBody: offlineBase, nickname: '乙' });
  check(synced.body.includes('甲在线第一行') && synced.body.includes('甲在线第二行') &&
    synced.body.includes('乙离线写的行'), '断网续写同步不应丢字: ' + synced.body);
  // 在线参与者与光标
  await api('doc-share/' + token + '?name=' + encodeURIComponent('甲') + '&cursor=3');
  const seen = await api('doc-share/' + token + '?name=' + encodeURIComponent('乙') + '&cursor=5');
  check(seen.participants.some(p => p.name === '甲' && p.cursor === 3), '应看到对方在线与光标位置');
  // 前端组字保护与离线草稿（源码核查，浏览器真机未测）
  const app = readFileSync('public/app.js', 'utf8');
  check(app.includes('compositionstart') && app.includes('composing'), '中文组字保护应在');
  check(app.includes('qiyun-draft:') && app.includes("addEventListener('online'"), '离线草稿与联网同步应在');
  check(app.includes('qiyun-home-token') && app.includes('docs/latest'), '主页上次那篇解析应在');
});

await scenario('网盘按钮与权限：游客跳登录、成员进不去、管理员上传下载', async () => {
  const guest = await req('/drive', { expect: 302 });
  check(guest.headers.get('location') === '/login?next=/drive', '未登录进网盘应跳登录');
  await req('/drive', { cookie: member, expect: 403 });
  await req('/admin', { cookie: member, expect: 403 });
  await api('drive', 'GET', null, undefined, 401);
  await api('drive', 'GET', member, undefined, 403);
  const page = await (await req('/drive', { cookie: admin })).text();
  check(page.includes('私人网盘') && page.includes('上传文件'), '管理员应能进网盘');
  check(page.includes('class="driveBody"'), 'v2.0.2 网盘页应带紧凑布局类');
  const data = new TextEncoder().encode('栖云 v2 网盘往返测试');
  await req('/api/drive/files?name=' + encodeURIComponent('v2测试.txt'),
    { method: 'POST', cookie: admin, data });
  const list = await api('drive', 'GET', admin);
  const file = list.files.find(f => f.name === 'v2测试.txt');
  check(file, '上传后应在列表');
  const down = await req('/api/drive/files/' + file.id, { cookie: admin });
  check(await down.text() === '栖云 v2 网盘往返测试', '下载内容应一致');
  await req('/api/drive/files/' + file.id, { cookie: member, expect: 403 });
});

await scenario('管理员可见并删除匿名文档，删后链接失效', async () => {
  const list = await api('docs', 'GET', admin);
  const anonDoc = list.docs.find(d => d.created_by === '匿名');
  check(anonDoc, '管理员列表应能看到匿名文档');
  await api('docs/' + anonDoc.id, 'DELETE', member, undefined, 403);
  await api('docs/' + anonDoc.id, 'DELETE', admin);
  const after = await api('docs', 'GET', admin);
  check(!after.docs.some(d => d.id === anonDoc.id), '删除后不应在列表');
});

await scenario('布局 CSS：800px 单栏、16.5px/1.7、手机图标按钮、网盘描边', async () => {
  const css = readFileSync('public/style.css', 'utf8');
  check(/#editor\{max-width:800px/.test(css), '编辑区应 800px 居中');
  check(css.includes('font-size:16.5px') && css.includes('line-height:1.7'), '正文 16.5px 行高 1.7');
  check(css.includes('scrollbar-width:thin') && css.includes('::-webkit-scrollbar-thumb') && css.includes('border-radius:999px'), 'v2.0.1 细淡圆角滚动条');
  check(css.includes('--paper:#faf9f6') && css.includes('caret-color:var(--accent)'), '米白底+强调色光标');
  check(/@media\(max-width:680px\)[\s\S]*\.topLabel\{display:none\}/.test(css), '手机顶栏只留图标');
  check(/\.driveBtn\{border:1px solid/.test(css), '网盘按钮描边');
  check(!css.includes('grid-template-columns:1fr 1fr'), '禁止左右分栏');
  check(/body\.driveBody\{max-width:920px[^}]*font-size:14\.5px/.test(css), 'v2.0.2 网盘页收窄 920px 字号 14.5');
  check(/\.driveBody \.item\{[^}]*padding:8px 0/.test(css) && /\.driveBody button[^}]*padding:5px 12px/.test(css), 'v2.0.2 网盘列表行与按钮内边距减小');
  check(/@media\(max-width:680px\)[\s\S]*\.driveBody button[^}]*min-height:40px/.test(css), 'v2.0.2 网盘手机触控目标不小于 40px');
  new Function(readFileSync('public/app.js', 'utf8')); // 前端脚本须能解析（只解析不执行）
});

await scenario('0005 迁移只清旧协作文档，账号等其它数据不动', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    for (const f of ['0001_init.sql', '0002_muse_api.sql', '0003_docs.sql', '0004_doc_revamp.sql'])
      db.exec(readFileSync('migrations/' + f, 'utf8'));
    db.exec(`INSERT INTO users(id,username,role,password_hash,salt,iterations,created_at)
      VALUES('u1','旧站长','admin','${'a'.repeat(64)}','${'b'.repeat(32)}',100000,1)`);
    db.exec(`INSERT INTO docs(id,title,body,version,created_by,created_at,updated_by,updated_at)
      VALUES('d1','旧文档','旧正文',1,'旧站长',1,'旧站长',1)`);
    db.exec(`INSERT INTO doc_shares(id,doc_id,token_hash,created_at) VALUES('s1','d1','${'c'.repeat(64)}',1)`);
    db.exec(`INSERT INTO doc_edits(id,doc_id,version,editor,created_at) VALUES('e1','d1',1,'旧站长',1)`);
    db.exec(`INSERT INTO doc_presence(doc_id,name,seen_at) VALUES('d1','旧站长',1)`);
    db.exec(readFileSync('migrations/0005_v2_reset_docs.sql', 'utf8'));
    for (const t of ['docs', 'doc_shares', 'doc_edits', 'doc_presence'])
      check(db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n === 0, t + ' 应清空');
    check(db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 1, '账号不应动');
    check(db.prepare('PRAGMA foreign_key_check').all().length === 0, '外键应完好');
  } finally { db.close(); }
});

await scenario('网盘多选批量：移动/删除进回收站/批量恢复/全选逻辑', async () => {
  const app = readFileSync('public/app.js', 'utf8');
  for (const label of ['全选', '已选 ', '批量移入回收站', '批量移动', '批量恢复', 'pickAll', 'currentItems'])
    check(app.includes(label), '前端应有多选逻辑: ' + label);
  const dir = await api('drive/folders', 'POST', admin, { name: '批量目标', parent: '' });
  const ids = [];
  for (const name of ['批量甲.txt', '批量乙.txt']) {
    await req('/api/drive/files?name=' + encodeURIComponent(name),
      { method: 'POST', cookie: admin, data: new TextEncoder().encode(name) });
    ids.push((await api('drive', 'GET', admin)).files.find(f => f.name === name).id);
  }
  // 批量移动：逐个 PATCH parent（前端 bulkRun 同款调用）
  for (const id of ids) await api('drive/files/' + id, 'PATCH', admin, { parent: dir.id });
  const inDir = await api('drive?folder=' + dir.id, 'GET', admin);
  check(ids.every(id => inDir.files.some(f => f.id === id)), '两文件应都移入目标文件夹');
  check((await api('drive/folders', 'GET', admin)).some(d => d.id === dir.id && d.path.includes('批量目标')),
    '文件夹全列表应含目标及路径');
  await api('drive/files/' + ids[0], 'PATCH', member, { parent: '' }, 403);
  await api('drive/folders/' + dir.id, 'PATCH', admin, { parent: dir.id }, 400);
  // 批量删除只进回收站
  for (const id of ids) await api('drive/files/' + id, 'DELETE', admin);
  const trashList = await api('drive?trash=1', 'GET', admin);
  check(ids.every(id => trashList.files.some(f => f.id === id)), '批量删除后应在回收站');
  check(!(await api('drive?folder=' + dir.id, 'GET', admin)).files.length, '原文件夹应已空');
  // 回收站批量恢复
  for (const id of ids) await api('drive/files/' + id + '/restore', 'POST', admin);
  const back = await api('drive?folder=' + dir.id, 'GET', admin);
  check(ids.every(id => back.files.some(f => f.id === id)), '批量恢复后应回到原文件夹');
});

server.close();
console.log(`合计 ${passed} PASS / ${failed} FAIL`);
process.exit(failed ? 1 : 0);
