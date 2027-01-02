import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { wrangler } from './wrangler.mjs';

const local = process.argv.includes('--in-process');
const r2 = !local && process.argv.includes('--r2');
const memory = local && process.argv.includes('--memory');
const MiB = 1024 ** 2;
const vars = {
  SETUP_TOKEN: randomBytes(32).toString('hex'), TURNSTILE_BYPASS:'1', LOCAL_BUCKET:r2?'0':'1',
  TEST_MAX_BYTES:String(24*MiB), TEST_WARN_BYTES:String(10*MiB), TEST_MEMBER_BYTES:String(256*1024)
};
console.log(memory ? '补充验证 · Worker.fetch + SQLite + 进程内临时桶（未启动 Wrangler）' : local ? '补充验证 · Worker.fetch + SQLite + 本地模拟 B2 S3（未启动 Wrangler）' :
  '正式集成验证 · Wrangler --local + D1 + '+(r2?'Miniflare R2':'进程内临时桶'));
let server;
try {
  server = local ? (await import('./local.mjs')).inProcess(vars,memory) : await wrangler(vars,r2);
} catch (e) {
  console.error('FAIL 环境启动：'+(e.code || e.message));
  process.exit(1);
}
const { origin, send } = server;
const fake = 'Fictional-Only-A9!';
const changed = 'Fictional-Only-B9!';
const rootName = '虚构站长';
const memberName = '测试云朵';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const sha = data => createHash('sha256').update(Buffer.from(data)).digest('hex');
const check = (ok, label='断言未满足') => { if (!ok) throw Error(label); };
let passed=0, failed=0;
async function scenario(name, fn) {
  const n = ++scenario.count;
  try { await fn(); passed++; console.log('PASS '+n+' '+name); }
  catch (e) {
    failed++;
    // 不输出请求、凭据、响应正文或分享 URL。
    const line = /integration\.mjs:(\d+):/.exec(e.stack?.split('\n').slice(1).join('\n') || '')?.[1];
    console.error('FAIL '+n+' '+name+'（第 '+(line || '?')+' 行，'+
      (/^(HTTP |断言|检查)/.test(e.message) ? e.message : e.name)+'）');
  }
}
scenario.count=0;
async function request(path,{ method='GET', cookie, data, expect=200, headers={}, csrf=true }={}) {
  const h = new Headers(headers);
  if (cookie) h.set('cookie',cookie);
  if (method !== 'GET' && csrf) { h.set('origin',origin); if (!path.startsWith('/s/')) h.set('x-qiyun','1'); }
  if (data && Object.getPrototypeOf(data) === Object.prototype) {
    data = JSON.stringify(data);
    h.set('content-type','application/json');
  }
  const res = await send(origin+path,{ method, headers:h, body:data, redirect:'manual' });
  check([expect].flat().includes(res.status),'HTTP '+res.status+'，期望 '+expect);
  check(res.headers.get('x-content-type-options') === 'nosniff' && !!res.headers.get('content-security-policy'));
  return res;
}
const api = async (path,method='GET',cookie,data,expect=200) =>
  (await request('/api/'+path,{method,cookie,data,expect})).json();
const login = async (username,password=fake,expect=200) => {
  const res = await request('/api/login',{method:'POST',data:{ username,password },expect});
  if (expect !== 200) return;
  const cookie = res.headers.get('set-cookie');
  check(['HttpOnly','Secure','SameSite=Lax','Max-Age='].every(flag=>cookie.includes(flag)));
  return cookie.split(';')[0];
};
function form(body='',files=[],parent) {
  const f = new FormData();
  f.set('body',body);
  if (parent) f.set('parent',parent);
  for (const [name,data,type] of files) f.append('files',new Blob([data],{type}),name);
  return f;
}
let admin, member, memberId, kept, attachmentId, multiFile;
const invite = (seconds) => api('admin/invites','POST',admin,seconds ? {seconds} : {});
const register = (invite,username=memberName,expect) => api('register','POST',null,{username,password:fake,invite},expect);
const drive = (path='',method='GET',data,expect) => api('drive'+path,method,admin,data,expect);
const put = (name,data,expect) => drive('/files?name='+encodeURIComponent(name),'POST',data,expect);
const download = (id,options={}) => request('/api/drive/files/'+id,{cookie:admin,...options});
const board = async () => (await api('board')).posts;
const stats = () => api('admin/usage','GET',admin);
const share = (id,data={}) => drive('/files/'+id+'/share','POST',data);
const redeem = (path,password='',expect=200) => request(path,{method:'POST',data:new URLSearchParams({password}),expect});

try {
  await scenario('首次设置、关闭入口、安全头、跨站请求保护与静态资源', async () => {
    const data = {username:rootName,password:fake,token:vars.SETUP_TOKEN};
    await request('/setup');
    await request('/api/setup',{method:'POST',data,csrf:false,expect:403});
    await api('setup','POST',null,{...data,token:randomUUID()},403);
    await api('setup','POST',null,data);
    await api('setup','POST',null,data,403);
    await request('/setup',{expect:403});
    admin = await login(rootName);
    check((await api('me','GET',admin)).user.role === 'admin');
    for (const path of ['/','/admin','/drive','/login','/register','/app.js','/style.css','/hills.svg']) {
      const page = await request(path,{cookie:admin});
      check((await page.text()).length > 100);
    }
    await request('/api/admin/invites',{cookie:admin,method:'POST',data:{},csrf:false,expect:403});
  });
  await scenario('邀请码注册、并发单次使用、过期和作废', async () => {
    const valid = await invite();
    check(Math.abs(valid.expires-Date.now()/1000-7*86400)<5);
    await register(valid.code);
    await register(valid.code,'虚构访客',400);
    const expired = await invite(1);
    const revoked = await invite();
    await api('admin/invites/'+revoked.id,'DELETE',admin);
    await register(revoked.code,'虚构访客',400);
    const race = await invite();
    const results = await Promise.all(['云甲','云乙'].map(username => request('/api/register',{
      method:'POST',data:{username,password:fake,invite:race.code},expect:[200,400]})));
    check(results.filter(r=>r.ok).length===1);
    await wait(1100);
    await register(expired.code,'虚构访客',400);
    member = await login(memberName);
    memberId = (await api('me','GET',member)).user.id;
  });
  await scenario('留言、真实 PNG、回复关系、删除自己留言及图片数量', async () => {
    const image = ['云.png',png,'image/png'];
    const first = await api('board','POST',member,form('合成小图 <测试>',[image]));
    kept = first.id;
    const item = (await board()).find(p=>p.id===kept);
    attachmentId = item.attachments[0].id;
    const imageRes = await request('/api/board/attachments/'+attachmentId+'?preview=1');
    check(imageRes.headers.get('content-type')==='image/png' && sha(await imageRes.arrayBuffer())===sha(png));
    const reply = await api('board','POST',member,form('一朵回复',[],kept));
    check((await board()).find(p=>p.id===reply.id).reply_to===memberName);
    await api('board/'+reply.id,'DELETE',member);
    check(!(await board()).some(p=>p.id===reply.id));
    await api('board','POST',member,form('',Array(10).fill(image)),400);
  });
  await scenario('成员被所有网盘和后台接口拒绝', async () => {
    const id = randomUUID();
    for (const page of ['/drive','/admin']) await request(page,{cookie:member,expect:403});
    const paths = [
      'GET drive','POST drive/folders','PATCH drive/folders/#','DELETE drive/folders/#',
      'POST drive/files','GET drive/files/#','PATCH drive/files/#','DELETE drive/files/#',
      'POST drive/files/#/restore','DELETE drive/files/#/purge','POST drive/files/#/post',
      'POST drive/files/#/share','GET drive/shares','DELETE drive/shares/#','POST drive/uploads',
      'GET drive/uploads/#','PUT drive/uploads/#/1','POST drive/uploads/#/complete','DELETE drive/uploads/#',
      'GET admin/people','GET admin/usage','PATCH admin/users/#','POST admin/invites',
      'DELETE admin/invites/#','PATCH board/#','DELETE board/attachments/#','POST board/attachments/#/save'
    ];
    for (const entry of paths) {
      const [method,path] = entry.split(' ');
      await api(path.replace('#',id),method,member,undefined,403);
    }
  });
  await scenario('游客能看公开内容，不能留言、上传或进管理页', async () => {
    await request('/board');
    check((await board()).some(p=>p.id===kept));
    await api('upload-check','POST',null,{sizes:[1]},401);
    await api('board','POST',null,form('游客'),401);
    await api('board','POST',null,form('',[['图.png',png,'image/png']]),401);
    await api('drive/files','POST',null,png,401);
    const adminRedirect = await request('/admin',{expect:302});
    check(adminRedirect.headers.get('location') === '/login?next=/admin', '未登录进后台应跳登录');
  });
  await scenario('文件夹、上传下载、范围、改名、搜索、回收站与彻删', async () => {
    const folder = await drive('/folders','POST',{name:'初春'});
    await drive('/folders/'+folder.id,'PATCH',{name:'初夏'});
    const data = Buffer.from('abc123456789');
    const file = await drive('/files?name=a.txt&folder='+folder.id,'POST',data);
    await drive('/folders/'+folder.id,'DELETE',null,409);
    check(sha(await (await download(file.id)).arrayBuffer())===sha(data));
    const range = await download(file.id+'?preview=1',{headers:{Range:'bytes=2-5'},expect:206});
    check(await range.text()==='c123' && range.headers.get('content-range')==='bytes 2-5/12');
    check(await (await download(file.id,{headers:{Range:'bytes=-2'},expect:206})).text()==='89');
    await download(file.id,{headers:{Range:'bytes=30-'},expect:416});
    await drive('/files/'+file.id,'PATCH',{name:'晴天.txt'});
    check((await drive('?q='+encodeURIComponent('晴天'))).files[0].id===file.id);
    const total = (await stats()).total;
    await drive('/files/'+file.id,'DELETE');
    check((await stats()).total===total && (await drive('?trash=1')).files[0].id===file.id);
    await download(file.id,{expect:404});
    await drive('/files/'+file.id+'/restore','POST');
    check(await (await download(file.id)).text()===data.toString());
    await drive('/files/'+file.id,'DELETE');
    await drive('/files/'+file.id+'/purge','DELETE');
    await drive('/folders/'+folder.id,'DELETE');
    check((await stats()).total===total-data.length);
  });
  await scenario('多分片中断与续传、完整哈希、取消清理', async () => {
    const payload = Buffer.alloc(8*MiB+12345,73);
    payload.fill(22,8*MiB);
    const init = await drive('/uploads','POST',{name:'断点.bin',size:payload.length});
    const url = '/uploads/'+init.uploadId;
    await drive(url+'/1','PUT',payload.subarray(0,init.partSize));
    await drive(url+'/complete','POST',null,409);
    check((await drive(url)).parts.join(',')==='1' && !(await drive()).files.length);
    await drive(url+'/2','PUT',payload.subarray(init.partSize));
    multiFile = (await drive(url+'/complete','POST')).id;
    check(sha(await (await download(multiFile)).arrayBuffer())===sha(payload));
    await drive(url,'GET',null,404);
    const again = await drive('/uploads','POST',{name:'取消.bin',size:10});
    await drive('/uploads/'+again.uploadId+'/1','PUT',Buffer.alloc(10));
    await drive('/uploads/'+again.uploadId,'DELETE');
    await drive('/uploads/'+again.uploadId,'GET',null,404);
    check((await drive()).files.length===1);
  });
  await scenario('分享单文件、口令、过期、撤销、并发次数和密码限速', async () => {
    const file = await put('样例.txt',Buffer.from('专属内容'));
    const open = await share(file.id);
    const expired = await share(file.id,{seconds:1});
    await request(open.path);
    const escaped = await put('<b>演示.txt',Buffer.from('abc'));
    const page = await request((await share(escaped.id)).path);
    check((await page.text()).includes('&lt;b&gt;演示') && page.headers.get('referrer-policy')==='strict-origin');
    await request(open.path,{method:'POST',csrf:false,expect:403});
    check(await (await redeem(open.path+'?id='+multiFile)).text()==='专属内容');
    await request('/api/board/attachments/'+file.id,{expect:404});
    await download(attachmentId,{expect:404});
    const locked = await share(file.id,{password:fake});
    await redeem(locked.path,changed,403);
    check(await (await redeem(locked.path,fake)).text()==='专属内容');
    for (let i=0;i<5;i++) await redeem(locked.path,changed,403);
    await redeem(locked.path,changed,429);
    const once = await share(file.id,{max:1});
    const concurrent = await Promise.all([1,2,3].map(()=>redeem(once.path,'',[200,410])));
    check(concurrent.filter(r=>r.ok).length===1);
    await request(once.path,{expect:410});
    await drive('/shares/'+open.id,'DELETE');
    await request(open.path,{expect:410});
    await wait(1100);
    await redeem(expired.path,'',410);
    check((await (await request(expired.path,{expect:410})).text()).includes('过期'));
  });
  await scenario('管理留言、停用、启用、重置密码、注销', async () => {
    await api('board/'+kept,'PATCH',admin,{pinned:true});
    check((await board())[0].pinned===1);
    await api('board/'+kept,'PATCH',admin,{pinned:false});
    await api('board/'+kept,'DELETE',admin);
    await request('/api/board/attachments/'+attachmentId,{expect:404});
    const path = 'admin/users/'+memberId;
    await api(path,'PATCH',admin,{disabled:true});
    check(!(await api('me','GET',member)).user);
    await login(memberName,fake,401);
    await api(path,'PATCH',admin,{disabled:false});
    member = await login(memberName);
    await api(path,'PATCH',admin,{password:changed});
    check(!(await api('me','GET',member)).user);
    await login(memberName,fake,401);
    member = await login(memberName,changed);
    await api('logout','POST',member);
    check(!(await api('me','GET',member)).user);
    member = await login(memberName,changed);
  });
  await scenario('HTML/SVG 强制下载、图片魔数、媒体和文本预览', async () => {
    for (const name of ['落叶.html','云.svg']) {
      const f = await put(name,Buffer.from(name.endsWith('svg') ? '<svg></svg>' : '<html></html>'));
      const res = await download(f.id+'?preview=1');
      check(res.headers.get('content-disposition').startsWith('attachment') && res.headers.get('content-security-policy').includes('sandbox'));
    }
    await put('伪造.jpg',Buffer.from('invalid'),415);
    await api('board','POST',member,form('',[['图.png','123456','image/png']]),415);
    await api('board','POST',member,form('',[['图.png','123456','text/html']]),415);
    const media = [['图.png',png,'image/png'],['资料.pdf','%PDF-1.7','application/pdf'],
      ['文字.txt','示例','text/plain'],['录音.mp3','ID3abc','audio/mpeg'],['短片.mp4','1234ftypisom','video/mp4']];
    for (const [name,data,type] of media) {
      const f = await put(name,Buffer.from(data));
      const res = await download(f.id+'?preview=1');
      check(res.headers.get('content-type').startsWith(type) && res.headers.get('content-disposition').startsWith('inline'));
    }
  });
  await scenario('成员个人上限、预警、管理员余量、总上限及分片复核', async () => {
    await register((await invite()).code,'容量测试');
    const quotaUser = await login('容量测试');
    const upload = size=>form('',[['附件.bin',Buffer.alloc(size),'application/octet-stream']]);
    await api('upload-check','POST',quotaUser,{sizes:[128*1024,128*1024]});
    await api('upload-check','POST',quotaUser,{sizes:[128*1024,128*1024+1]},413);
    await api('board','POST',quotaUser,upload(257*1024),413);
    check((await api('board','POST',quotaUser,upload(20_000_001),413)).error.includes('20 MB'));
    const initial = await stats();
    check(initial.maximum === 24*MiB && initial.warning===10*MiB);
    const pending = await drive('/uploads','POST',{name:'复核.bin',size:50});
    const task = '/uploads/'+pending.uploadId;
    await drive(task+'/1','PUT',Buffer.alloc(50));
    const filler = await put('临时占位.bin',Buffer.alloc(initial.maximum-initial.total-1));
    const race = await Promise.all(['a','b'].map(name=>request('/api/drive/files?name='+name,{
      method:'POST',cookie:admin,data:Buffer.alloc(1),expect:[200,413]
    })));
    check(race.filter(r=>r.ok).length===1 && (await stats()).total===initial.maximum);
    const last = await race.find(r=>r.ok).json();
    await api('board','POST',quotaUser,upload(1),413);
    check((await (await request('/',{cookie:admin})).text()).includes('暂停成员上传'));
    await put('满.bin',Buffer.alloc(1),413);
    await drive(task+'/complete','POST',null,413);
    await drive(task,'DELETE');
    await drive('/files/'+filler.id,'DELETE');
    await put('回收站仍占用.bin',Buffer.alloc(1),413);
    await drive('/files/'+filler.id+'/purge','DELETE');
    await drive('/files/'+last.id,'DELETE');
    await drive('/files/'+last.id+'/purge','DELETE');
    const warning = await put('预警.bin',Buffer.alloc(initial.warning-initial.total));
    await api('board','POST',quotaUser,upload(1),413);
    await api('upload-check','POST',quotaUser,{sizes:[1]},413);
    await put('余量.bin',Buffer.alloc(2));
    await drive('/files/'+warning.id,'DELETE');
    await drive('/files/'+warning.id+'/purge','DELETE');
    check((await stats()).total===initial.total+2);
  });
  await scenario('留言与登录失败过频返回中文 429', async () => {
    let blocked = false;
    for (let i=0;i<7;i++) {
      const res = await request('/api/board',{cookie:member,method:'POST',data:form('虚构留言 '+i),expect:[200,429]});
      if (res.status===429) { blocked = (await res.json()).error.includes('频繁'); break; }
    }
    check(blocked);
    for (let i=0;i<5;i++) await login('虚构无此人',fake,401);
    await login('虚构无此人',fake,429);
  });
  await scenario('网盘与留言双向独立复制、删除附件和原帖后核对字节', async () => {
    const data = Buffer.from('云间独立副本');
    const f = await put('小记.txt',data);
    const post = await drive('/files/'+f.id+'/post','POST',{body:'附件副本'});
    const a = (await board()).find(p=>p.id===post.id).attachments[0];
    check(a.id!==f.id && sha(await (await request('/api/board/attachments/'+a.id)).arrayBuffer())===sha(data));
    await api('board/'+post.id,'DELETE',member,undefined,403);
    const saved = await api('board/attachments/'+a.id+'/save','POST',admin);
    await request('/api/board/attachments/'+a.id);
    await api('board/'+post.id,'DELETE',admin);
    for (const id of [f.id,saved.id]) check(sha(await (await download(id)).arrayBuffer())===sha(data));
    const another = await api('board','POST',admin,form('保留文字',[['云.svg','<svg/>','image/svg+xml']]));
    const row = (await board()).find(p=>p.id===another.id).attachments[0];
    const url = 'board/attachments/'+row.id;
    check((await request('/api/'+url+'?preview=1')).headers.get('content-disposition').startsWith('attachment'));
    await api(url,'DELETE',admin);
    await request('/api/'+url,{expect:404});
    check((await board()).some(p=>p.id===another.id));
  });
  if (local && !failed) {
    server.verify();
    console.log('附加检查通过 · 摘要格式、独立盐值、上传任务清理、存储对象与元数据一致');
  }
} finally { await server.close(); }
console.log('合计 '+passed+' PASS / '+failed+' FAIL');
if (failed || passed!==13) process.exitCode=1;
