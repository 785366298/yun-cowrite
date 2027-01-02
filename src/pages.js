// v2.0.2 页面壳：主页即协作文档（单栏纸面、薄顶栏），网盘按钮右上角描边。
function escape(value) {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&#39;');
}
const html = (text, status = 200) => new Response(text, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const SUBTITLE = '文件有处安放，话有地方留下';
// 网盘按钮：未登录跳登录（登录后回跳网盘），已登录直进；非管理员进网盘页会被服务端 403。
const driveBtn = c => `<a id="driveBtn" class="driveBtn" href="${c.user ? '/drive' : '/login?next=/drive'}">网盘</a>`;
function shell(c, title, content, status = 200, interactive = false, local = false, opts = {}) {
  const user = c.user;
  const path = c.url.pathname;
  const admin = user?.role === 'admin';
  const link = (url, label) => `<a href="${url}" ${path === url ? 'aria-current="page"' : ''}>${label}</a>`;
  const site = ''; // 真人验证已取消，不渲染验证框
  const header = opts.minimal ? '' : `<header class="siteTop">
    <a class="brand" href="/">栖云小站</a><span class="brandSub">${SUBTITLE}</span>
    <nav>${user ? link('/board','全部文档') : ''}${admin ? link('/admin','管理') : ''}</nav>
    <span class="push"></span>
    ${user ? `<span class="identity">${escape(user.username)}</span>${interactive ? '<button class="link" id="logout">退出</button>' : ''}` : link('/login','登录')}
    ${driveBtn(c)}</header>`;
  return html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    ${opts.noindex ? '<meta name="robots" content="noindex,nofollow">' : ''}<meta name="theme-color" content="#faf9f6"><title>${escape(title)} · 栖云小站 Qiyun</title>
    <link rel="stylesheet" href="/style.css">${interactive ? '<script type="module" src="/app.js"></script>' : ''}</head>
    <body data-id="${escape(user?.id)}" data-role="${escape(user?.role)}" data-site="${site}" data-local="${local ? 1 : 0}"${opts.editor ? ' class="editorBody"' : opts.bodyClass ? ` class="${opts.bodyClass}"` : ''}>
    ${header}
    <main${opts.editor ? ' class="paperMain"' : ''}>${content}</main>
    ${opts.minimal ? '' : `<footer><span>栖云小站 · Qiyun · v2.0.2</span><span>${SUBTITLE}</span></footer>`}
    <dialog id="dialog"></dialog><div id="toast" role="status" hidden></div></body></html>`, status);
}
export function errorPage(c, problem) {
  return shell(c,'小站提示',`<section class="card narrow"><small>${problem.status}</small>
    <h1>${escape(problem.message)}</h1><a href="/">回主页写文档</a>　<a href="/login">登录</a></section>`, problem.status);
}
export function sharePage(c, row) {
  return shell(c,'文件分享',`<section class="card narrow"><small>来自栖云小站的分享</small>
    <h1>${escape(row.name)}</h1><p>${row.size.toLocaleString('zh-CN')} 字节 · ${row.expires_at ? '有效期至 ' + new Date(row.expires_at*1000).toISOString().slice(0,16).replace('T',' ') + ' UTC' : '长期有效'}</p>
    <form method="post">${row.password_hash ? '<label>分享密码<input type="password" name="password" required maxlength="128" autocomplete="off"></label>' : ''}
    <button>下载文件</button></form>${row.max_downloads ? `<p>剩余可下载 ${row.max_downloads - row.downloads} 次</p>` : ''}</section>`);
}
function account(path, title) {
  const login = path === '/login';
  return `<section class="card narrow"><h1>${title}</h1><p>${login ? '欢迎回来。' + SUBTITLE + '。' :
    path === '/setup' ? '创建第一位管理员。完成后此入口将关闭。' : '小站不开放注册，只接受邀请，邀请码仅可使用一次。'}</p>
    <form id="account">${login ? '' : path === '/setup' ?
      '<label>设置令牌<input type="password" name="token" required autocomplete="off"></label>' :
      '<label>邀请码<input name="invite" required autocomplete="off"></label>'}
    <label>用户名<input name="username" autocomplete="username" minlength="2" maxlength="32" required></label>
    <label>密码<input type="password" name="password" placeholder="8 至 128 个字符" autocomplete="${login ? 'current' : 'new'}-password" required minlength="8" maxlength="128"></label>
    ${path === '/register' ? '<div class="challenge"></div>' : ''}<button>${title}</button></form>
    <p>${login ? '<a href="/register">有邀请码？加入小站</a>' : '<a href="/login">返回登录</a>'}</p></section>`;
}
// 编辑器：主页（ref=home，前端解析上次那篇）/ 文档页 / 分享页共用同一套薄顶栏。
// 顶栏：左站名小字+可改标题；右依次 新建、分享、历史、预览、更多，最右网盘描边按钮。
function editorHtml(c, ref) {
  const guest = ref.startsWith('share:') || (ref === 'home' && !c.user);
  const admin = c.user?.role === 'admin';
  const btn = (id, icon, label) =>
    `<button id="${id}" class="topBtn" title="${label}"><span class="topIcon" aria-hidden="true">${icon}</span><span class="topLabel">${label}</span></button>`;
  return `<div id="editor" data-ref="${escape(ref)}" data-admin="${admin ? 1 : 0}">
    <div class="docTop">
      <a class="docBrand" href="/" title="栖云小站 Qiyun · ${SUBTITLE}">栖云小站</a>
      <input id="docTitle" aria-label="文档标题" maxlength="120" placeholder="未命名文档">
      <span class="push"></span>
      ${btn('newDocTop','＋','新建')}
      ${btn('shareDoc','↗','分享')}
      ${btn('historyDoc','◷','历史')}
      ${btn('togglePreview','◐','预览')}
      <details class="docMenu"><summary class="topBtn" title="更多"><span class="topIcon" aria-hidden="true">⋯</span><span class="topLabel">更多</span></summary>
        <div class="menuBox">
          <a id="exportDoc" href="#">导出 .md</a>
          <label class="menuItem" id="importItem">导入 .md<input type="file" id="importDoc" accept=".md,.markdown,.txt,text/markdown" hidden></label>
          ${c.user ? '<a href="/board">全部文档</a>' : ''}
          ${admin ? '<a href="/admin">小站管理</a>' : ''}
          ${admin && !guest ? '<button id="deleteDoc" class="link danger">删除文档</button>' : ''}
          ${c.user ? '<button id="logout" class="link">退出登录</button>' : '<a href="/login">管理员登录</a>'}
        </div></details>
      ${driveBtn(c)}
    </div>
    <div id="conflict" class="warning" hidden></div>
    <div class="docSingle"><textarea id="docBody" aria-label="Markdown 正文" placeholder="开始写…"></textarea>
    <article id="docPreview" class="previewMd" hidden></article></div>
    <section id="historyBox" class="card" hidden><h2>历史版本</h2><div id="docEdits"></div></section>
    <div class="docFoot">
      <span id="participants" class="participants" aria-label="在线参与者"></span>
      <span id="onlineCount" class="muted"></span>
      ${guest ? '<label class="nick">名字<input id="nickname" maxlength="32" placeholder="你的名字"></label>' : ''}
      <span class="push"></span>
      <span id="saveState" class="saveState muted">加载中…</span>
    </div></div>`;
}
export function page(c, title, stats, local, docRef) {
  const path = c.url.pathname;
  const authenticated = !!c.user;
  let content;
  if (docRef) {
    content = `${stats && stats.total >= stats.warning ? '<p class="warning">存储空间接近或已达上限，已暂停成员上传。<a href="/admin">查看容量</a></p>' : ''}`
      + editorHtml(c, docRef);
    const shareDoc = docRef.startsWith('share:');
    return shell(c, docRef === 'home' ? '栖云小站' : '协作文档', content, 200, true, local,
      { noindex: shareDoc, minimal: true, editor: true });
  }
  switch (path) {
    case '/board':
      content = `<div class="heading"><div><h1>全部文档</h1><p>最近编辑的排在前面。主页默认打开最近编辑的那篇。</p></div>
        ${authenticated ? '<span class="row"><label class="btn ghost picker">导入 .md<input type="file" id="importDoc" accept=".md,.markdown,.txt,text/markdown"></label><button id="newDoc">＋ 新建文档</button></span>' : ''}</div>
        ${authenticated ? '<div class="row toolbar"><input type="search" id="docSearch" placeholder="搜索文档标题" aria-label="搜索文档"></div>' : ''}
        ${authenticated ? '<section class="card" id="docs"></section>' :
          '<section class="card"><p>不用登录，直接新建一篇匿名文档，把链接发给别人就能一起写。链接就是钥匙，请妥善保管。</p><button id="newAnonDoc">＋ 新建匿名文档</button>　<a href="/login">管理员登录 →</a></section>'}`;
      break;
    case '/drive':
      content = `<div class="heading"><h1>私人网盘</h1><div class="row"><button id="newFolder" class="ghost">新建文件夹</button>
        <label class="btn picker">＋ 上传文件<input type="file" id="upload" multiple></label></div></div>
        <div class="row toolbar"><button class="link" id="root">全部文件</button><button class="link" id="trash">回收站</button>
        <button class="link" id="shares">分享管理</button>
        <form id="search" class="row push"><input type="search" name="q" aria-label="按文件名搜索" placeholder="搜索文件名"><button class="ghost">搜索</button></form></div>
        <section id="transfer" hidden class="card"></section><section class="card" id="listing"></section>`;
      break;
    case '/admin':
      content = `<div class="heading"><h1>小站管理</h1><a href="/board">管理文档 →</a></div>
        <section id="capacity" class="card"></section><section id="muse" class="card"><h2>Muse 接驳</h2></section><section class="card">
        <div class="heading"><h2>邀请码</h2><button id="invite">生成邀请码</button></div><div id="invites"></div></section>
        <section class="card"><h2>成员与用量</h2><div id="members"></div></section>`;
      break;
    default:
      content = account(path, title);
  }
  return shell(c, title, content, 200, true, local, path === '/drive' ? { bodyClass: 'driveBody' } : {});
}
