import { muse } from './muse.js';
import * as museAdmin from './muse-auth.js';
import { withBucket } from './bucket.js';
import { bypass, check, json, Problem } from './core.js';
import * as auth from './auth.js';
import * as drive from './drive.js';
import * as board from './board.js';
import * as shares from './shares.js';
import * as docs from './docs.js';
import { usage } from './storage.js';
import { page, errorPage, sharePage } from './pages.js';

// 每个路由显式声明权限。占位符只匹配一个路径段，未注册方法一律拒绝。
const routes = [];
function route(access, method, path, handler) {
  const pattern = new RegExp('^/api/' + path.replaceAll(':id','([0-9a-f-]{36})').replace(':token','([a-f0-9]{64})').replace(':n','([0-9]+)') + '$');
  routes.push({ access, method, pattern, handler });
}
route('public','POST','setup', auth.setup);
route('public','POST','register', auth.register);
route('public','POST','login', auth.login);
route('public','POST','logout', auth.logout);
route('public','GET','me', c => json({ user: c.user }));
route('public','GET','board', board.list);
route('public','GET','board/attachments/:id', board.file);
route('user','POST','upload-check', board.checkUpload);
route('user','POST','board', board.post);
route('user','DELETE','board/:id', board.deletePost);
route('admin','PATCH','board/:id', board.pin);
route('admin','DELETE','board/attachments/:id', board.deleteAttachment);
route('admin','POST','board/attachments/:id/save', drive.saveAttachment);
route('admin','GET','admin/people', auth.people);
route('admin','PATCH','admin/users/:id', auth.member);
route('admin','POST','admin/invites', auth.invite);
route('admin','DELETE','admin/invites/:id', auth.revokeInvite);
route('admin','GET','admin/muse', museAdmin.status);
route('admin','POST','admin/muse/token', museAdmin.manage);
route('admin','POST','admin/muse/token/rotate', museAdmin.manage);
route('admin','DELETE','admin/muse/token', museAdmin.manage);
route('admin','GET','admin/usage', async c => json(await usage(c)));
route('admin','GET','drive', drive.list);
route('admin','POST','drive/folders', drive.mkdir);
route('admin','GET','drive/folders', drive.folders);
route('admin','PATCH','drive/folders/:id', drive.rename);
route('admin','DELETE','drive/folders/:id', drive.rmdir);
route('admin','POST','drive/folders/:id/restore', drive.restore);
route('admin','DELETE','drive/folders/:id/purge', drive.purge);
route('admin','POST','drive/files', drive.upload);
route('admin','GET','drive/files/:id', drive.download);
route('admin','PATCH','drive/files/:id', drive.rename);
route('admin','DELETE','drive/files/:id', drive.trash);
route('admin','POST','drive/files/:id/restore', drive.restore);
route('admin','DELETE','drive/files/:id/purge', drive.purge);
route('admin','POST','drive/files/:id/post', board.fromDrive);
route('admin','POST','drive/files/:id/share', shares.create);
route('admin','GET','drive/shares', shares.list);
route('admin','DELETE','drive/shares/:id', shares.revoke);
route('admin','POST','drive/uploads', drive.initiate);
route('admin','GET','drive/uploads/:id', drive.status);
route('admin','PUT','drive/uploads/:id/:n', drive.part);
route('admin','POST','drive/uploads/:id/complete', drive.complete);
route('admin','DELETE','drive/uploads/:id', drive.abort);
route('public','POST','docs/anon', docs.createAnon);
route('user','GET','docs/latest', docs.latest);
route('user','GET','docs', docs.list);
route('user','POST','docs', docs.create);
route('user','GET','docs/:id', docs.get);
route('user','PUT','docs/:id', docs.put);
route('admin','DELETE','docs/:id', docs.remove);
route('admin','POST','docs/:id/restore', docs.restore);
route('user','POST','docs/:id/share', docs.share);
route('user','DELETE','docs/:id/share', docs.unshare);
route('user','GET','docs/:id/export', docs.download);
route('user','GET','docs/:id/history/:n', docs.historyGet);
route('user','POST','docs/:id/history-restore', docs.historyRestore);
route('public','GET','doc-share/:token', docs.guestGet);
route('public','PUT','doc-share/:token', docs.guestPut);
route('public','GET','doc-share/:token/export', docs.guestDownload);
route('public','POST','doc-share/:token/share', docs.guestShare);
route('public','DELETE','doc-share/:token/share', docs.guestUnshare);
route('public','GET','doc-share/:token/history/:n', docs.guestHistoryGet);
route('public','POST','doc-share/:token/history-restore', docs.guestHistoryRestore);

function authorize(c, access) {
  if (access === 'public') return;
  check(c.user, 401, '请先登录');
  if (access === 'admin') check(c.user.role === 'admin', 403, '仅管理员可以访问');
}
function csrf(c, form = false) {
  const origin = c.req.headers.get('origin');
  const same = origin === c.url.origin;
  check((!origin || same) && c.req.headers.get('sec-fetch-site') !== 'cross-site' &&
    (form ? same : c.req.headers.get('x-qiyun') === '1'), 403, '请求来源验证失败，请刷新页面后重试');
}
const titles = { '/': '栖云小站', '/board': '全部文档', '/drive': '私人网盘', '/admin': '小站管理',
  '/login': '登录', '/register': '邀请码注册', '/setup': '首次设置' };
async function dispatch(c) {
  const path = c.url.pathname;
  const method = c.req.method;
  if (method === 'GET' && ['/app.js','/style.css','/hills.svg'].includes(path)) {
    return c.env.ASSETS.fetch(c.req);
  }
  if (path==='/api/muse' || path.startsWith('/api/muse/')) return muse(c);
  c.user = await auth.current(c);
  if (path.startsWith('/api/')) {
    if (/^\/api\/(admin|drive)(\/|$)/.test(path)) authorize(c,'admin');
    for (const r of routes) {
      if (r.method !== method) continue;
      const match = r.pattern.exec(path);
      if (!match) continue;
      authorize(c, r.access);
      if (method !== 'GET') csrf(c);
      return r.handler(c, ...match.slice(1));
    }
  }
  const share = /^\/s\/([a-f0-9]{64})$/.exec(path);
  if (share && method === 'POST') {
    csrf(c, true);
    return shares.download(c, share[1]);
  }
  if (share && method === 'GET') return sharePage(c, await shares.resolve(c, share[1]));
  const docPage = /^\/(doc)\/([0-9a-f-]{36})$/.exec(path) || /^\/(d)\/([a-f0-9]{64})$/.exec(path);
  if (docPage && method === 'GET') {
    if (docPage[1] === 'doc') authorize(c,'user');
    return page(c, '协作文档', null, bypass(c), docPage[1] === 'doc' ? docPage[2] : 'share:' + docPage[2]);
  }
  check(method === 'GET' && Object.hasOwn(titles,path), 404, '没有找到这一页');
  // 网盘/后台：未登录跳登录页（登录后回跳），已登录非管理员 403。
  if ((path === '/drive' || path === '/admin') && !c.user)
    return new Response(null, { status: 302, headers: { Location: '/login?next=' + path } });
  if (path === '/drive' || path === '/admin') authorize(c,'admin');
  if (path === '/setup') check(await auth.setupOpen(c), 403, '首次设置已关闭');
  const stats = path === '/' && c.user?.role === 'admin' ? await usage(c) : null;
  // v2.0.0：主页就是协作文档页，打开即写（前端解析「上次那篇」）。
  return page(c, titles[path], stats, bypass(c), path === '/' ? 'home' : undefined);
}

function secured(response) {
  const headers = new Headers(response.headers);
  if (!headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; " +
      "style-src 'self'; connect-src 'self' https://challenges.cloudflare.com; img-src 'self' blob:; " +
      "frame-src 'self' https://challenges.cloudflare.com; media-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  // 原生分享表单需保留 Origin，绝不向 Referer 写入路径中的令牌。
  headers.set('Referrer-Policy', 'strict-origin');
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  return new Response(response.body, { status: response.status, headers });
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const c = { req, env:withBucket(env,url), url };
    try { return secured(await dispatch(c)); }
    catch (err) {
      let problem = err;
      if (!(err instanceof Problem)) {
        problem = /UNIQUE constraint|FOREIGN KEY constraint|inactive parent/i.test(err.message)
          ? new Problem(409, '名称重复或关联内容已变化，请刷新后重试')
          : new Problem(500, '小站暂时无法处理，请稍后重试');
      }
      return secured(c.url.pathname.startsWith('/api/')
        ? json({ error: problem.message }, problem.status) : errorPage(c, problem));
    }
  },
  async scheduled(_, env) { await drive.cleanup(withBucket(env)); }
};
