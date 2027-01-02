const $ = selector => document.querySelector(selector);
const { id:me, role, site, local } = document.body.dataset;
const admin = role === 'admin';
const MiB = 1024 ** 2;
const dialog = $('#dialog');
const date = value => new Date(value*1000).toLocaleString('zh-CN',{hour12:false});
const quotaSize = bytes => bytes < 1_000_000 ? size(bytes) : bytes < 1_000_000_000 ?
  (bytes/1_000_000).toFixed(2)+' MB' : (bytes/1_000_000_000).toFixed(2)+' GB';
const size = bytes => bytes < 1024 ? bytes+' 字节' : bytes < MiB ? (bytes/1024).toFixed(1)+' KiB' :
  bytes < 1024*MiB ? (bytes/MiB).toFixed(2)+' MiB' : (bytes/(1024*MiB)).toFixed(2)+' GiB';
function el(tag, props={}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter(child=>child != null));
  return node;
}
const box = (style,...children) => el('div',{className:style},...children);
const small = text => el('small',{},text);
const link = (label,href,className='') => el('a',{href,className},label);
const btn = (text, action, style='link') => el('button',{type:'button',className:style,onclick:()=>perform(action)},text);
const field = (label,name,options={}) => el('label',{},label,el('input',{name,required:true,...options}));
const empty = text => el('p',{className:'empty'},text);
const heading = text => el('h2',{},text);
let toastTimer;
function notice(message) {
  clearTimeout(toastTimer);
  const area = dialog.open ? $('#dialog .feedback') : $('#toast');
  area.textContent = message;
  area.hidden = false;
  toastTimer = setTimeout(()=>area.hidden=true,4800);
}
async function perform(action) {
  try { await action(); }
  catch (e) { notice(e instanceof Error && !(e instanceof TypeError) ? e.message : '操作失败，请检查连接后重试'); }
}
async function api(path,method='GET',body) {
  const headers = { 'X-Qiyun':'1' };
  if (body && !(body instanceof FormData)) {
    headers['Content-Type']='application/json';
    body=JSON.stringify(body);
  }
  const response = await fetch('/api/'+path,{method,headers,body,cache:'no-store'});
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || '请求失败');
    error.status=response.status;
    throw error;
  }
  return result;
}
function pop(title,...children) {
  if (dialog.open) dialog.close();
  dialog.replaceChildren(box('heading',heading(title),btn('关闭',()=>dialog.close())),
    ...children,el('p',{hidden:true,className:'feedback',role:'alert'}));
  dialog.showModal();
}
function reveal(title,value) {
  const area = el('textarea',{readOnly:true,value,rows:3});
  pop(title,el('p',{},'只显示这一次，请及时复制并妥善保管。'),area,
    btn('复制',async()=>{
      area.select();
      try { await navigator.clipboard.writeText(value); notice('已复制'); }
      catch { notice('请手动复制已选中的内容'); }
    },''));
}
dialog.addEventListener('close',()=>{ if (!dialog.open) dialog.replaceChildren(); });

let turnstileReady;
async function challenge(node) {
  if (!node || local==='1') return;
  if (!site) throw new Error('尚未配置人机验证');
  if (!turnstileReady) {
    turnstileReady = new Promise((resolve,reject)=>{
      const script = el('script',{src:'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
        onload:()=>resolve(window.turnstile),onerror:()=>reject(new Error('人机验证未加载，请刷新重试'))});
      document.head.append(script);
    });
  }
  const widget = await turnstileReady;
  if (node.isConnected) node.dataset.widget=widget.render(node,{sitekey:site,language:'zh-cn',size:'flexible'});
}
function bind(form,submit) {
  const widget = form.querySelector('.challenge');
  perform(()=>challenge(widget));
  form.onsubmit = event=>{
    event.preventDefault();
    const button = form.querySelector('button:not([type=button])');
    if (button.disabled) return;
    button.disabled=true;
    perform(async()=>{
      try {
        const data=new FormData(form);
        if (widget && local!=='1') {
          const answer = data.get('cf-turnstile-response');
          if (!answer) throw new Error('请先完成人机验证');
          data.set('challenge',answer);
          data.delete('cf-turnstile-response');
        }
        await submit(data);
      } finally {
        button.disabled=false;
        if (widget?.isConnected && widget.dataset.widget) window.turnstile?.reset(widget.dataset.widget);
      }
    });
  };
}
function ask(title,inputs,submit,caption='确定') {
  const form=el('form',{},...inputs,el('button',{},caption));
  pop(title,form);
  bind(form,async data=>{
    await submit(Object.fromEntries(data));
    if (form.isConnected) dialog.close();
  });
}
function confirmAction(title,text,submit) {
  ask(title,[el('p',{},text)],submit,'确认操作');
}
if ($('#logout')) $('#logout').onclick=()=>perform(async()=>{
  await api('logout','POST');
  location.assign('/');
});
if ($('#account')) bind($('#account'),async data=>{
  const page=location.pathname.slice(1);
  await api(page,'POST',Object.fromEntries(data));
  // 网盘按钮未登录跳登录时带 next=/drive，登录后直接进网盘；只允许站内简单路径防开放重定向。
  const next = new URLSearchParams(location.search).get('next');
  location.replace(page==='login' ? (/^\/[a-z]+$/.test(next || '') ? next : '/') : '/login');
});

// 通过 DOM 文本节点呈现用户输入，链接仅由内部路由和资源 UUID 组成。
function preview(name,mime,path) {
  const src='/api/'+path+'?preview=1';
  let view;
  if (mime.startsWith('image/')) view=el('img',{src,alt:name});
  else if (/^(video|audio)\//.test(mime)) view=el(mime.split('/')[0],{src,controls:true});
  else view=el('iframe',{src,title:name});
  pop(name,box('preview',view),link('下载原文件','/api/'+path,'btn'));
}
function canPreview(name,mime) {
  return mime!=='application/octet-stream' && !/\.(svgz?|x?html?|xml|xht|mhtml?|js|css|php|shtml)$/i.test(name);
}
const line = (name,desc,tools,pick) => box('item',pick||null,box('info',name,small(desc)),box('row',...tools));
function shareDialog(file) {
  ask('分享单个文件',[
    small(file.name+' · 下列选项均可留空'),
    field('分享密码','password',{type:'password',required:false,minLength:8,maxLength:128,autocomplete:'new-password',placeholder:'至少 8 位，留空则免密'}),
    field('有效天数','days',{type:'number',min:1,max:3650,required:false,placeholder:'长期有效'}),
    field('最多下载次数','max',{type:'number',min:1,required:false,placeholder:'不限次数'})
  ],async data=>{
    const {path}=await api('drive/files/'+file.id+'/share','POST',{
      password:data.password,seconds:data.days ? Number(data.days)*86400 : null,max:Number(data.max)||null
    });
    reveal('分享链接',location.origin+path);
  },'生成链接');
}
let folder='', trash=false, search='';
// 网盘多选：path -> {path,name}，当前列表项供全选；切目录/搜索/回收站时在 loadDrive 清空。
let selected=new Map(), currentItems=[];
function pickBox(item) {
  const box=el('input',{type:'checkbox',className:'pick','aria-label':'选择 '+item.name});
  box.checked=selected.has(item.path);
  box.onchange=()=>{ box.checked?selected.set(item.path,item):selected.delete(item.path); refreshBulk(); };
  return box;
}
let bulkBar=null;
function refreshBulk() {
  if (!bulkBar) return;
  const n=selected.size;
  bulkBar.querySelector('.bulkCount').textContent=n?`已选 ${n} 项`:'';
  bulkBar.querySelectorAll('.bulkAct').forEach(b=>b.disabled=!n);
  const all=bulkBar.querySelector('.pickAll');
  all.checked=currentItems.length>0 && currentItems.every(i=>selected.has(i.path));
  all.indeterminate=!all.checked && n>0;
}
async function bulkRun(action) {
  const items=[...selected.values()];
  let ok=0; const failed=[];
  for (const item of items) {
    try { await action(item); ok++; } catch { failed.push(item.name); }
  }
  await loadDrive();
  notice(`完成 ${ok} 项`+(failed.length?`，失败 ${failed.length} 项：${failed.join('、')}`:''));
}
function bulkToolbar() {
  const all=el('input',{type:'checkbox',className:'pick pickAll','aria-label':'全选'});
  all.onchange=()=>{
    selected=all.checked?new Map(currentItems.map(i=>[i.path,i])):new Map();
    document.querySelectorAll('#listing .pick[data-path]').forEach(b=>b.checked=selected.has(b.dataset.path));
    refreshBulk();
  };
  const acts=trash
    ? [btn('批量恢复',()=>bulkRun(i=>api(i.path+'/restore','POST')),'ghost bulkAct')]
    : [btn('批量移动',async()=>{
        const dirs=await api('drive/folders');
        const select=el('select',{name:'parent','aria-label':'目标文件夹'},
          el('option',{value:''},'全部文件（根目录）'),
          ...dirs.map(d=>el('option',{value:d.id},d.path)));
        ask('移动已选 '+selected.size+' 项到',[el('label',{},'目标文件夹',select)],
          data=>bulkRun(i=>api(i.path,'PATCH',{parent:data.parent})));
      },'ghost bulkAct'),
       btn('批量移入回收站',()=>confirmAction('将已选 '+selected.size+' 项移入回收站？',
         [...selected.values()].map(i=>i.name).join('、'),
         ()=>bulkRun(i=>api(i.path,'DELETE'))),'ghost bulkAct')];
  bulkBar=box('row bulkBar',el('label',{className:'bulkAll'},all,'全选'),
    el('span',{className:'bulkCount muted'}),...acts);
  refreshBulk();
  return bulkBar;
}
async function loadShares() {
  selected=new Map(); currentItems=[]; bulkBar=null;
  const list=await api('drive/shares');
  $('#listing').replaceChildren(heading('分享管理'),...list.map(s=>{
    const status = s.revoked?'已撤销':s.expires_at && s.expires_at*1000<=Date.now()?'已过期':
      s.max_downloads && s.downloads>=s.max_downloads?'次数已用完':s.protected?'需密码':'免密';
    return line(s.name,status+' · 已下载 '+s.downloads+' / '+(s.max_downloads||'不限')+
      (s.expires_at?' · 截止 '+date(s.expires_at):''),
      s.revoked?[]:[btn('撤销',()=>confirmAction('撤销这条分享？',s.name,async()=>{
        await api('drive/shares/'+s.id,'DELETE');
        await loadShares();
      }),'link danger')]);
  }));
  if (!list.length) $('#listing').append(empty('还没有分享链接'));
}
function rename(path,value='') {
  ask(value?'重命名':'新建文件夹',[field('名称','name',{value,maxLength:180})],async data=>{
    await api(path,value?'PATCH':'POST',{...data,parent:folder});
    await loadDrive();
  });
}
function fileLine(file) {
  const path=(file.type==='folder'?'drive/folders/':'drive/files/')+file.id;
  const tools=[];
  if (trash) {
    if (!file.purging) tools.push(btn('恢复',async()=>{
      await api(path+'/restore','POST'); await loadDrive();
    }));
    tools.push(btn('彻底删除',()=>confirmAction('彻底删除后无法恢复',file.name,async()=>{
      await api(path+'/purge','DELETE'); await loadDrive();
    }),'link danger'));
  } else {
    if (canPreview(file.name,file.mime)) tools.push(btn('预览',()=>preview(file.name,file.mime,path)));
    tools.push(link('下载','/api/'+path),btn('分享',()=>shareDialog(file)),
btn('重命名',()=>rename(path,file.name)),
      btn('移入回收站',()=>confirmAction('移入回收站？',file.name,async()=>{
        await api(path,'DELETE'); await loadDrive();
      }),'link danger'));
  }
  const item={path,name:file.name};
  currentItems.push(item);
  const pick=pickBox(item); pick.dataset.path=path;
  return line((file.type==='folder'?'▰　':'')+file.name,size(file.size)+' · '+date(file.deleted_at||file.created_at)+
    (file.purging?' · 清除中，暂不可恢复':''),tools,pick);
}
async function loadDrive() {
  const query = new URLSearchParams({folder,trash:trash?'1':'0',q:search});
  const data=await api('drive?'+query);
  selected=new Map(); currentItems=[];
  const list=$('#listing');
  list.replaceChildren(heading(search?'搜索结果':trash?'回收站':data.folder?.name || '全部文件'));
  if (trash) list.append(small('回收站仍占容量。超过 7 天后自动清除，恢复或彻底删除文件夹会处理整个目录。'));
  if (search) list.append(btn('清除搜索',()=>navigate(folder,trash)));
  else if (data.folder) list.append(btn('← 返回上一级',()=>navigate(data.folder.parent_id)));
  const rows=[];
  for (const dir of data.folders) {
    const path='drive/folders/'+dir.id;
    const item={path,name:dir.name};
    currentItems.push(item);
    const pick=pickBox(item); pick.dataset.path=path;
    rows.push(line(btn('▰　'+dir.name,()=>navigate(dir.id)),'文件夹',[
      btn('重命名',()=>rename(path,dir.name)),
      btn('移入回收站',()=>confirmAction('将空文件夹移入回收站？',dir.name,async()=>{
        await api(path,'DELETE'); await loadDrive();
      }),'link danger')
    ],pick));
  }
  rows.push(...data.files.map(fileLine));
  if (rows.length) list.append(bulkToolbar());
  list.append(...rows);
  if (!data.files.length && !data.folders.length) list.append(empty(search?'没有匹配的文件':trash?'回收站是空的':'还没有文件，上传一份吧。'));
}
async function navigate(id='',recycle=false) {
  folder=id || ''; trash=recycle; search='';
  $('#search').reset();
  await loadDrive();
}

// 上传采用 XHR 以获取实际发送进度。只保存任务 UUID、文件特征及分片信息。
const resumeKey='qiyun.upload.'+me;
let active=null, busy=false, cancelled=false;
function readTask() {
  const data=localStorage.getItem(resumeKey);
  return data ? JSON.parse(data) : null;
}
function transfer(file,method,path,offset,bar) {
  return new Promise((resolve,reject)=>{
    const xhr=active=new XMLHttpRequest();
    xhr.open(method,'/api/drive/'+path);
    xhr.setRequestHeader('X-Qiyun','1');
    xhr.upload.onprogress=e=>{bar.value=offset+e.loaded;};
    xhr.onerror=()=>reject(new Error('连接中断，请重新选择文件继续'));
    xhr.onabort=()=>reject(new Error('已中断上传'));
    xhr.onload=()=>{
      if (xhr.status===200) resolve();
      else {
        let error;
        try { error=JSON.parse(xhr.responseText).error; } catch { /* 非 JSON 网关响应 */ }
        reject(new Error(error || '上传失败，请重试'));
      }
    };
    xhr.send(file);
  });
}
async function abortUpload() {
  cancelled=true;
  active?.abort();
  const task=readTask();
  if (task) {
    try { await api('drive/uploads/'+task.uploadId,'DELETE'); }
    catch (e) { if (e.status!==404) throw e; }
    localStorage.removeItem(resumeKey);
  }
  $('#transfer').hidden=true;
}
function showPending() {
  const task=readTask();
  const tray=$('#transfer');
  tray.hidden=!task;
  if (task) tray.replaceChildren(box('row','重新选择「'+task.name+'」继续上传，已传 '+task.parts.length+' 片。',
    btn('选择文件',()=>$('#upload').click()),btn('取消任务',abortUpload,'link danger')));
}
async function uploadFile(file,target) {
  let task=readTask();
  if (task && (task.name!==file.name || task.size!==file.size || task.modified!==file.lastModified)) {
    throw new Error('请先继续或取消上次上传');
  }
  const bar=el('progress',{max:file.size || 1,value:0});
  const tray=$('#transfer');
  tray.hidden=false;
  tray.replaceChildren(box('row',file.name,bar,btn('取消上传',abortUpload)));
  if (!task && file.size<=8*MiB) {
    await api('upload-check','POST',{sizes:[file.size]});
    if (cancelled) return;
    await transfer(file,'POST','files?'+new URLSearchParams({folder:target,name:file.name}),0,bar);
    return;
  }
  if (!task) {
    const data={name:file.name,size:file.size,folder:target,type:file.type};
    const init=await api('drive/uploads','POST',data);
    task={...data,...init,modified:file.lastModified,parts:[]};
    localStorage.setItem(resumeKey,JSON.stringify(task));
    if (cancelled) return abortUpload();
  }
  const path='uploads/'+task.uploadId;
  let status;
  try { status=await api('drive/'+path); }
  catch (e) {
    if (e.status===404) localStorage.removeItem(resumeKey);
    throw e;
  }
  const {partSize,parts}=status;
  for (let start=0,n=1;start<file.size;start+=partSize,n++) {
    if (cancelled) return;
    if (!parts.includes(n)) {
      await transfer(file.slice(start,start+partSize),'PUT',path+'/'+n,start,bar);
      if (cancelled) return;
      parts.push(n);
      localStorage.setItem(resumeKey,JSON.stringify({...task,parts}));
    }
    bar.value=Math.min(start+partSize,file.size);
  }
  if (cancelled) return;
  tray.replaceChildren('正在合并文件…');
  await api('drive/'+path+'/complete','POST');
  localStorage.removeItem(resumeKey);
}
if ($('#listing')) {
  $('#root').onclick=()=>perform(()=>navigate());
  $('#trash').onclick=()=>perform(()=>navigate('',true));
  $('#shares').onclick=()=>perform(loadShares);
  $('#newFolder').onclick=()=>rename('drive/folders');
  bind($('#search'),async data=>{
    search=data.get('q').trim();
    await loadDrive();
  });
  $('#upload').onchange=()=>perform(async()=>{
    if (busy) return;
    busy=true; cancelled=false;
    const input=$('#upload');
    const target=folder;
    input.disabled=true;
    try {
      for (const file of input.files) {
        await uploadFile(file,target);
        if (cancelled) break;
      }
      if (!cancelled) { await navigate(target); notice('上传完成'); }
    } finally {
      input.value=''; input.disabled=false;
      active=null; busy=false; showPending();
    }
  });
  perform(loadDrive);
  perform(showPending);
}

const museActions={
  authenticate:'身份验证',token_create:'生成钥匙',token_rotate:'轮换钥匙',token_revoke:'撤销钥匙',
  health:'检查状态',list:'浏览网盘',detail:'查看详情',mkdir:'新建文件夹',upload_init:'准备上传',
  upload_complete:'完成上传',download:'申请下载',move:'移动',rename:'重命名',move_rename:'移动并重命名',
  edit:'编辑',copy:'复制',share_create:'创建分享',share_close:'关闭分享',trash:'移入回收站',
  trash_list:'查看回收站',restore:'恢复',auto_purge:'自动清除',admin_purge:'管理员彻底删除'
};
async function loadMuse() {
  const {token,trash,recent}=await api('admin/muse');
  const active=token && !token.revoked_at;
  const when=t=>t?date(t):'暂无';
  const state=!token?'尚未生成':active?'已启用':'已撤销';
  const change=action=>confirmAction(action+' Muse 万能钥匙？',
    action==='生成'?'持有者可读写网盘、分享和移入回收站，请仅交给受信任的 Muse。':'原钥匙将立即失效。已签发的短期地址会在到期后失效。',
    async()=>{
      const result=await api('admin/muse/token'+(action==='轮换'?'/rotate':''),action==='撤销'?'DELETE':'POST');
      if (result.token) reveal('Muse 万能钥匙 · 请存入安全库',result.token);
      await loadMuse();
    });
  const actions=active?[btn('轮换',()=>change('轮换'),'ghost'),btn('撤销',()=>change('撤销'),'link danger')]:
    [btn('生成钥匙',()=>change('生成'),'')];
  const records=el('details',{},el('summary',{},'最近操作 · '+recent.length+' 条'),
    ...recent.map(r=>line((museActions[r.action]||'未知操作')+' · '+(r.result==='ok'?'成功':'失败'),
      when(r.created_at)+(r.file_id?' · 文件编号 '+r.file_id:'')+' · 请求编号 '+r.request_id,[])));
  $('#muse').replaceChildren(box('heading',heading('Muse 接驳'),box('row',...actions)),
    el('p',{},'Muse 万能钥匙 · '+state+(token?.revoked_at?'于 '+when(token.revoked_at):'')),
    small('生成时间 '+when(token?.created_at)+'　最近使用 '+when(token?.last_used_at)),
    line('回收站 · '+trash.count+' 项 · '+quotaSize(trash.bytes),'保留 7 天，最近自动清除 '+when(trash.lastPurge),
      [link('打开网盘','/drive')]),records);
}

async function loadAdmin() {
  const [s,{users,invites}] = await Promise.all([api('admin/usage'),api('admin/people')]);
  const capacity=$('#capacity');
  capacity.replaceChildren(heading('小站容量'),el('progress',{value:s.total,max:s.maximum}),
    box('row','已用 '+quotaSize(s.total)+' / '+quotaSize(s.maximum),small('网盘（含回收站） '+quotaSize(s.drive)),small('留言附件 '+quotaSize(s.board))));
  if (s.total>=s.warning) capacity.append(el('p',{className:'warning'},'空间接近或已达上限，已暂停成员上传。'));
  $('#invites').replaceChildren(...invites.map(inv=>{
    const state=inv.used_by ? '已由 '+inv.used_by+' 使用' : inv.revoked ? '已作废' : inv.expires_at*1000<=Date.now() ? '已过期' : '';
    return line(state||'待使用','编号 '+inv.id.slice(0,8)+' · 到期 '+date(inv.expires_at),state?[]:[
      btn('作废',()=>confirmAction('作废邀请码？',inv.id.slice(0,8),async()=>{
        await api('admin/invites/'+inv.id,'DELETE'); await loadAdmin();
      }),'link danger')]);
  }));
  if (!invites.length) $('#invites').append(empty('还没有生成邀请码'));
  $('#members').replaceChildren(...users.map(user=>{
    const path='admin/users/'+user.id;
    const action=user.disabled?'启用':'停用';
    return line(user.username+(user.disabled?'（已停用）':''),quotaSize(user.used)+' / '+quotaSize(s.perMember),[
      btn(action,()=>confirmAction(action+'这位成员？',user.username,async()=>{
        await api(path,'PATCH',{disabled:!user.disabled}); await loadAdmin();
      })),btn('重置密码',()=>ask('重置 '+user.username+' 的密码',[
        small('直接设置新密码，所有现有会话将失效。'),
        field('新密码','password',{type:'password',minLength:8,maxLength:128,autocomplete:'new-password'})
      ],async data=>{ await api(path,'PATCH',data); await loadAdmin(); },'重置密码'))
    ]);
  }));
  if (!users.length) $('#members').append(empty('还没有成员'));
}
if ($('#capacity')) {
  $('#invite').onclick=()=>ask('生成邀请码',[field('有效天数','days',{type:'number',value:7,min:1,max:365})],async data=>{
    const invite=await api('admin/invites','POST',{seconds:Number(data.days)*86400});
    reveal('邀请码 · '+invite.id.slice(0,8),invite.code);
    await loadAdmin();
  });
  perform(loadAdmin);
  perform(loadMuse);
}


// 协作文档（MeetingWords 式单页共写；Markdown 原始 HTML 一律转义为文本，防 XSS）
function md(text) {
  const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g,'<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g,'<a href="$2" rel="noreferrer noopener">$1</a>');
  const out=[]; let list=null, code=null;
  for (const raw of text.split('\n')) {
    if (code !== null) { if (raw.startsWith('```')) { out.push('<pre><code>'+esc(code.join('\n'))+'</code></pre>'); code=null; } else code.push(raw); continue; }
    if (raw.startsWith('```')) { code=[]; continue; }
    const li = raw.match(/^\s*[-*] (.*)$/);
    if (li) { if (!list) { list=[]; out.push(list); } list.push('<li>'+inline(li[1])+'</li>'); continue; }
    list=null;
    const h = raw.match(/^(#{1,6}) (.*)$/);
    if (h) out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
    else if (/^---+$/.test(raw.trim())) out.push('<hr>');
    else if (raw.startsWith('> ')) out.push('<blockquote>'+inline(raw.slice(2))+'</blockquote>');
    else if (raw.trim()) out.push('<p>'+inline(raw)+'</p>');
  }
  if (code !== null) out.push('<pre><code>'+esc(code.join('\n'))+'</code></pre>');
  return out.map(x => Array.isArray(x) ? '<ul>'+x.join('')+'</ul>' : x).join('\n');
}
let allDocs = [];
async function loadDocs() {
  const {docs, trash} = await api('docs');
  allDocs = docs;
  const q = ($('#docSearch')?.value || '').trim().toLowerCase();
  const shown = q ? docs.filter(d => d.title.toLowerCase().includes(q)) : docs;
  const render = (list, deleted) => list.map(d => line(
    deleted ? d.title : link(d.title, '/doc/'+d.id),
    d.updated_by+' · '+date(d.updated_at)+' · v'+d.version,
    deleted ? [btn('恢复', async()=>{ await api('docs/'+d.id+'/restore','POST'); await loadDocs(); })]
      : admin ? [btn('删除',()=>confirmAction('删除文档？',d.title+' 将移入文档回收站，分享链接同时关闭。',async()=>{
          await api('docs/'+d.id,'DELETE'); await loadDocs(); }),'link danger')] : []));
  const boxEl = $('#docs');
  if (boxEl) {
    boxEl.replaceChildren(...(shown.length ? render(shown) : [empty(q ? '没有匹配的文档。' : '还没有文档，新建一篇开始写。')]));
    if (trash.length && !q) boxEl.append(heading('文档回收站'), ...render(trash, true));
  }
  const recent = $('#recentDocs');
  if (recent) recent.replaceChildren(...(docs.length ? docs.slice(0,3).map(d =>
    el('article',{className:'card note'}, link(d.title,'/doc/'+d.id), small(d.updated_by+' · '+date(d.updated_at))))
    : [empty('还没有文档。')]));
}
if ($('#newDoc')) $('#newDoc').onclick = () => perform(async () => {
  const {id} = await api('docs','POST',{});
  location.assign('/doc/'+id);
});
if ($('#docSearch')) $('#docSearch').oninput = () => perform(loadDocs);
if ($('#importDoc') && !$('#editor')) $('#importDoc').onchange = e => perform(async () => {
  const file = e.target.files[0]; if (!file) return;
  const text = await file.text();
  const title = file.name.replace(/\.(md|markdown|txt)$/i,'').slice(0,120) || '导入的文档';
  const {id} = await api('docs','POST',{ title, body: text });
  location.assign('/doc/'+id);
});
if ($('#newAnonDoc')) $('#newAnonDoc').onclick = () => perform(async () => {
  const {path} = await api('docs/anon','POST',{});
  location.assign(path);
});
if ($('#docs') || $('#recentDocs')) perform(loadDocs);

if ($('#editor')) perform(async () => {
  // v2.0.0 主页即文档：ref=home 时解析「上次那篇」——
  // 登录用户取服务端最近编辑的一篇（没有就新建空白）；匿名访客用本机记住的编辑链接
  // （第一次打开自动建一篇空白匿名文档并记住，刷新仍是这篇；不把他人的文档暴露给匿名访客）。
  const homeKey = 'qiyun-home-token';
  let ref = $('#editor').dataset.ref;
  const isHome = ref === 'home';
  if (isHome && me) {
    const {doc} = await api('docs/latest');
    ref = doc ? doc.id : (await api('docs','POST',{})).id;
  } else if (isHome) {
    let token = localStorage.getItem(homeKey);
    if (token) {
      try { await api('doc-share/'+token+'?name='+encodeURIComponent(localStorage.getItem('qiyun-guest-name') || '访客')); }
      catch { token = null; }
    }
    if (!token) {
      token = (await api('docs/anon','POST',{})).path.slice(3);
      localStorage.setItem(homeKey, token);
    }
    ref = 'share:'+token;
  }
  const guest = ref.startsWith('share:');
  const guestToken = guest ? ref.slice(6) : null;
  const base = guest ? 'doc-share/'+guestToken : 'docs/'+ref;
  const draftKey = 'qiyun-draft:'+ref;
  const nameKey = 'qiyun-guest-name';
  if (guest) {
    let saved = localStorage.getItem(nameKey);
    if (!saved) { saved = '访客-'+Math.floor(1000+Math.random()*9000); localStorage.setItem(nameKey, saved); }
    $('#nickname').value = saved;
    $('#nickname').onchange = () => localStorage.setItem(nameKey, $('#nickname').value.trim() || saved);
  }
  const nick = () => $('#nickname')?.value.trim() || '访客';
  const titleEl = $('#docTitle'), bodyEl = $('#docBody'), state = $('#saveState');
  $('#exportDoc').href = '/api/'+base+'/export';
  let version = 0, baseBody = '', baseTitle = '', dirty = false, timer = null, saving = false;
  let readOnly = false, lastSavedAt = null, editsCache = [], composing = false, lastInputAt = 0;
  const colors = ['#1f5b4e','#b3541e','#31588f','#7a3b69','#8a6d1a','#a02c2c','#2c6e7a','#5b4a8a'];
  const colorOf = name => colors[[...name].reduce((a,ch)=>a+ch.codePointAt(0),0) % colors.length];
  function showParticipants(people) {
    $('#onlineCount').textContent = people?.length ? people.length+' 人在线' : '';
    $('#participants').replaceChildren(...(people||[]).map(p => {
      const lineNo = p.cursor == null ? '' : ' · 第 '+(bodyEl.value.slice(0,p.cursor).split('\n').length)+' 行';
      return el('span',{className:'chip',title:p.name+lineNo,
        style:'background:'+colorOf(p.name)}, p.name.slice(0,2));
    }));
  }
  function showEdits(edits) {
    editsCache = edits || [];
    $('#docEdits').replaceChildren(...editsCache.map(e => box('row',
      small('v'+e.version+' · '+e.editor+' · '+date(e.created_at)),
      e.snap && !readOnly ? btn('查看', async () => {
        const h = await api(base+'/history/'+e.version);
        pop('v'+e.version+' · '+e.editor, el('pre',{className:'histBody'}, h.body || '（空）'));
      }) : null,
      e.snap && !readOnly ? btn('恢复此版', () =>
        confirmAction('恢复到 v'+e.version+'？','当前内容会先存为一个新版本，不会丢失。', async () => {
          const r = await api(base+'/history-restore','POST',
            { version: e.version, ...(guest ? { nickname: nick() } : {}) });
          version = r.version; baseBody = r.body; baseTitle = r.title;
          titleEl.value = r.title; bodyEl.value = r.body; dirty = false;
          localStorage.removeItem(draftKey); markSaved(r.updatedBy, r.updatedAt);
        })) : null)));
  }
  function markSaved(by, at) {
    lastSavedAt = at;
    state.textContent = '已保存 · '+(by||'')+' '+date(at)+' · v'+version;
  }
  function applyRemote(text) {
    // 把远端合并结果套进编辑框，尽量保住光标位置，不整段跳动
    const cur = bodyEl.value, pos = bodyEl.selectionStart ?? cur.length;
    let pre = 0;
    while (pre < cur.length && pre < text.length && cur[pre] === text[pre]) pre++;
    let suf = 0;
    while (suf < cur.length - pre && suf < text.length - pre &&
      cur[cur.length - 1 - suf] === text[text.length - 1 - suf]) suf++;
    bodyEl.value = text;
    const next = pos <= pre ? pos : Math.max(pre, text.length - (cur.length - pos));
    try { bodyEl.setSelectionRange(next, next); } catch { /* 非焦点时忽略 */ }
  }
  function show(doc) {
    version = doc.version; baseBody = doc.body; baseTitle = doc.title;
    titleEl.value = doc.title; bodyEl.value = doc.body;
    $('#docPreview').innerHTML = md(doc.body);
    showParticipants(doc.participants); showEdits(doc.edits);
    if (doc.mode === 'read') {
      readOnly = true;
      bodyEl.readOnly = true; titleEl.readOnly = true;
      if ($('#importItem')) $('#importItem').hidden = true;
      if ($('#nickname')) $('#nickname').disabled = false;
      state.textContent = '只读链接 · '+doc.updatedBy+' 修改于 '+date(doc.updatedAt)+' · v'+doc.version;
    } else markSaved(doc.updatedBy, doc.updatedAt);
  }
  async function fetchDoc() {
    const params = new URLSearchParams();
    if (guest) params.set('name', nick());
    if (document.activeElement === bodyEl) params.set('cursor', bodyEl.selectionStart);
    const qs = params.toString();
    return api(base + (qs ? '?'+qs : ''));
  }
  show(await fetchDoc());
  // 离线草稿恢复：本地有未同步内容就合并保存
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey) || 'null');
    if (draft && !readOnly && (draft.body !== baseBody || draft.title !== baseTitle)) {
      titleEl.value = draft.title; bodyEl.value = draft.body; dirty = true;
      state.textContent = '发现离线草稿，正在同步合并…';
      save();
    }
  } catch { localStorage.removeItem(draftKey); }
  async function save() {
    if (composing) { clearTimeout(timer); timer = setTimeout(save, 300); return; }
    if (saving || !dirty || readOnly) return;
    saving = true; state.textContent = '保存中…';
    const payload = { title: titleEl.value, body: bodyEl.value, baseVersion: version,
      baseBody, baseTitle, cursor: bodyEl.selectionStart,
      ...(guest ? { nickname: nick() } : {}) };
    try {
      const res = await fetch('/api/'+base, { method:'PUT', cache:'no-store',
        headers:{ 'X-Qiyun':'1', 'Content-Type':'application/json' }, body: JSON.stringify(payload) });
      const result = await res.json();
      if (res.status === 409 && result.current) {
        // 极小概率的并发竞态：基准不动、当前输入原样保留，重发一轮走服务端合并
        dirty = true; saving = false; return save();
      }
      if (!res.ok) throw new Error(result.error || '保存失败');
      version = result.version; baseBody = result.body; baseTitle = result.title;
      if (bodyEl.value === payload.body) {
        // 保存期间没再输入：才套用服务端合并结果
        if (result.body !== bodyEl.value && !composing) applyRemote(result.body);
        else if (result.body !== bodyEl.value) { dirty = true; }
        if (titleEl.value === payload.title) titleEl.value = result.title;
        dirty = false; localStorage.removeItem(draftKey);
      } else {
        // 保存期间又输入了新内容：绝不覆盖，保留现状马上再存一轮
        dirty = true;
        localStorage.setItem(draftKey, JSON.stringify({ title: titleEl.value, body: bodyEl.value }));
      }
      markSaved(result.updatedBy, result.updatedAt);
    } catch (e) {
      state.textContent = navigator.onLine ? '保存失败：'+e.message+'（内容已存本地，稍后自动重试）'
        : '已离线 · 内容保存在本机，联网后自动同步';
      clearTimeout(timer); timer = setTimeout(save, 4000);
    }
    saving = false;
    if (dirty && navigator.onLine) { clearTimeout(timer); timer = setTimeout(save, 150); }
  }
  const changed = () => {
    if (readOnly) return;
    dirty = true; lastInputAt = Date.now(); state.textContent = '未保存…';
    localStorage.setItem(draftKey, JSON.stringify({ title: titleEl.value, body: bodyEl.value }));
    clearTimeout(timer); timer = setTimeout(save, 350);
  };
  bodyEl.oninput = changed; titleEl.oninput = changed;
  bodyEl.addEventListener('compositionstart', () => { composing = true; });
  bodyEl.addEventListener('compositionend', () => { composing = false; changed(); });
  titleEl.addEventListener('compositionstart', () => { composing = true; });
  titleEl.addEventListener('compositionend', () => { composing = false; changed(); });
  window.addEventListener('online', () => { if (dirty) save(); });
  window.addEventListener('offline', () => { state.textContent = '已离线 · 内容保存在本机，联网后自动同步'; });
  setInterval(async () => {
    if (saving) return;
    try {
      const doc = await fetchDoc();
      showParticipants(doc.participants);
      if (doc.version !== version && !dirty && !saving && !composing &&
          Date.now() - lastInputAt > 900) {
        // 没在输入才套用远端；标题正在编辑时不抢
        const titleBusy = document.activeElement === titleEl;
        version = doc.version; baseBody = doc.body; baseTitle = doc.title;
        if (!titleBusy) titleEl.value = doc.title;
        if (bodyEl.value !== doc.body) applyRemote(doc.body);
        showEdits(doc.edits); markSaved(doc.updatedBy, doc.updatedAt);
      } else if (doc.version !== version && dirty) save(); // 触发服务端三方合并
    } catch { /* 轮询失败下次再试 */ }
  }, 1200);
  $('#togglePreview').onclick = () => {
    const pv = $('#docPreview'), showPv = pv.hidden;
    if (showPv) pv.innerHTML = md(bodyEl.value);
    pv.hidden = !showPv; bodyEl.hidden = showPv;
    $('#togglePreview .topLabel').textContent = showPv ? '编辑' : '预览';
    $('#togglePreview').title = showPv ? '编辑' : '预览';
  };
  $('#historyDoc').onclick = () => { $('#historyBox').hidden = !$('#historyBox').hidden; };
  $('#newDocTop').onclick = () => perform(async () => {
    if (me) { const {id} = await api('docs','POST',{}); location.assign('/doc/'+id); }
    else {
      const {path} = await api('docs/anon','POST',{});
      if (isHome) { localStorage.setItem(homeKey, path.slice(3)); location.assign('/'); }
      else location.assign(path);
    }
  });
  if ($('#importDoc')) $('#importDoc').onchange = e => perform(async () => {
    const file = e.target.files[0]; if (!file) return;
    const text = await file.text();
    const title = file.name.replace(/\.(md|markdown|txt)$/i,'').slice(0,120) || '导入的文档';
    if (me) { const {id} = await api('docs','POST',{ title, body: text }); location.assign('/doc/'+id); }
    else {
      const {path} = await api('docs/anon','POST',{ title, body: text });
      if (isHome) { localStorage.setItem(homeKey, path.slice(3)); location.assign('/'); }
      else location.assign(path);
    }
  });
  $('#shareDoc').onclick = () => perform(async () => {
    if (readOnly) {
      reveal('只读链接（只能看）', location.href);
      return;
    }
    const daysField = field('有效天数（0=长期）','days',{type:'number',value:0,min:0,max:3650});
    const days = () => Number(daysField.querySelector('input').value) || 0;
    const parts = [
      el('p',{},'链接就是钥匙：拿到的人不用注册免登录。换新或关闭后旧链接立即失效；不设有效期则长期有效。'),
      el('label',{},'有效天数（0 表示长期）', daysField.querySelector('input'))
    ];
    if (guest) {
      // 匿名文档：当前编辑链接就是自己的钥匙；可生成只读链接、换新编辑链接、关闭只读链接。
      parts.push(
        btn('复制当前编辑链接', async () => {
          reveal('编辑链接（能看能写）', location.origin + '/d/' + guestToken);
        },'btn'),
        btn('生成只读链接', async () => {
          const r = await api(base+'/share','POST',{ mode:'read', days:days() });
          reveal('只读链接（只能看）', location.origin + r.path);
        },'btn ghost'),
        btn('换新编辑链接（旧的立即失效）', () =>
          confirmAction('换新编辑链接？','旧编辑链接立即失效，拿到旧链接的人将进不来。', async () => {
            const r = await api(base+'/share','POST',{ mode:'edit', days:days() });
            if (isHome) { localStorage.setItem(homeKey, r.path.slice(3)); location.assign('/'); }
            else location.assign(r.path);
          }),'btn ghost'),
        btn('关闭只读链接', () =>
          confirmAction('关闭只读链接？','只读链接将立即失效，编辑链接不受影响。', async () => {
            await api(base+'/share','DELETE'); notice('只读链接已关闭'); dialog.close();
          }),'link danger'));
    } else {
      parts.push(
        btn('生成编辑链接', async () => {
          const r = await api(base+'/share','POST',{ mode:'edit', days:days() });
          reveal('编辑链接（能看能写）', location.origin + r.path);
        },'btn'),
        btn('生成只读链接', async () => {
          const r = await api(base+'/share','POST',{ mode:'read', days:days() });
          reveal('只读链接（只能看）', location.origin + r.path);
        },'btn ghost'),
        btn('关闭全部链接', () =>
          confirmAction('关闭全部链接？','编辑和只读链接将立即失效。', async () => {
            await api(base+'/share','DELETE'); notice('分享已关闭'); dialog.close();
          }),'link danger'));
    }
    pop('分享这篇文档', ...parts);
  });
  if ($('#deleteDoc')) $('#deleteDoc').onclick = () =>
    confirmAction('删除文档？','将移入文档回收站，可在全部文档里恢复；分享链接同时关闭。', async () => {
      await api(base,'DELETE'); location.assign('/'); });
  if (!readOnly) bodyEl.focus(); // 打开即写
});

