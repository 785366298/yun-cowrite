// 只跑本地 Worker、SQLite 和独立的模拟 S3。令牌只在测试进程中流转。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { inProcess } from './local.mjs';
import { cleanup } from '../src/drive.js';
import { day, now, PART } from '../src/core.js';

globalThis.fetch=async()=>{throw Error('禁止外部访问');};
const sha=data=>createHash('sha256').update(data).digest('hex');
const password='FICTIONAL-Muse-Test-Only-9!';
const profile={username:'虚构小站测试',password};
const tokenPath='/api/admin/muse/token';
const statusPath='/api/admin/muse';
const payload=Buffer.from('云间的虚构文本');
const dataFor=(name,data=payload,folder=null)=>({name,folder,size:data.length,mime:'application/octet-stream',sha256:sha(data)});
const file=id=>'files/'+id;
const restore=id=>'trash/'+id+'/restore';
const finish=id=>'uploads/'+id+'/complete';
const seven=7*day;
const setup='fictional-setup-for-local-test';
async function fixture(t) {
  const local=inProcess({SETUP_TOKEN:setup,TURNSTILE_BYPASS:'1'});
  t.after(()=>local.close());
  const {origin,env,send}=local;
  const one=(q,...args)=>env.DB.prepare(q).bind(...args).first();
  const rows=(q,...args)=>env.DB.prepare(q).bind(...args).all().results;
  const bucket=env.BUCKET;
  const web=async(path,method='GET',data,cookie,expected=200,extras={})=>{
    const headers=new Headers({origin,'X-Qiyun':'1',...extras});
    if (cookie) headers.set('cookie',cookie);
    const raw=data instanceof Buffer || data instanceof URLSearchParams;
    const res=await send(origin+path,{method,headers,body:raw?data:JSON.stringify(data)});
    assert.equal(res.status,expected,'网页接口状态 '+res.status);
    return res;
  };
  await web('/api/setup','POST',{...profile,token:setup});
  const login=async account=>(await web('/api/login','POST',account)).headers.get('set-cookie').split(';')[0];
  const admin=await login(profile);
  const manage=async(method,path=tokenPath,expected=200)=>(await web(path,method,undefined,admin,expected)).json();
  const {token}=await manage('POST');
  assert.ok(token && token.startsWith('qiyun_muse_'));
  const api=async(method,path,data,expected=200,options={})=>{
    const bearer='token' in options?options.token:token;
    const headers=new Headers(options.headers);
    if (bearer) headers.set('authorization','Bearer '+bearer);
    if (data!==undefined) headers.set('content-type','application/json');
    const res=await send(origin+'/api/muse/'+path,{method,headers,body:JSON.stringify(data)});
    const result=await res.json();
    assert.equal(res.status,expected,method+' '+path.split('?')[0]+' '+res.status+' '+(result.error?.code||''));
    assert.ok(/^[a-f\d-]{36}$/.test(result.requestId));
    assert.equal(res.headers.get('cache-control'),'private, no-store');
    if (expected!==200) {
      assert.ok(result.error.code && result.error.message);
      assert.deepEqual(Object.keys(result).sort(),['error','requestId']);
    }
    return result;
  };
  const get=(path,expected)=>api('GET',path,undefined,expected);
  const post=(path,data,expected)=>api('POST',path,data,expected);
  const del=(path,expected)=>api('DELETE',path,undefined,expected);
  const folder=async(name,parent)=> (await post('folders',{name,parent})).id;
  const put=async(info,data=payload,expected=204)=>{
    const r=await bucket.direct(info.url,{method:'PUT',headers:info.headers,body:data});
    assert.equal(r.status,expected);
  };
  const upload=async(name,parent,data=payload)=>{
    const info=await post('uploads/init',dataFor(name,data,parent));
    await put(info,data);
    return (await post(finish(info.uploadId),{idempotencyKey:randomUUID()})).id;
  };
  const key=id=>one('SELECT object_key FROM files WHERE id=?',id)?.object_key;
  const usage=()=>one('SELECT drive+board AS total FROM storage_usage').total;
  return {...local,bucket,one,rows,web,admin,manage,login,token,api,get,post,del,folder,put,upload,key,usage};
}
function scenario(label,fn) {
  test(label,async t=>fn(await fixture(t)));
}

test('01 增量迁移兼容旧数据、同名文件和原回收站，容量口径不变',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(readFileSync('migrations/0001_init.sql','utf8'));
    db.exec("INSERT INTO folders VALUES('old',NULL,'旧夹',1)");
    for (let i=1;i<=3;i++) db.prepare("INSERT INTO files VALUES(?,'old','同名','同名',?,4,'text/plain',1,?)")
      .run(randomUUID(),randomUUID(),i===3?10:null);
    db.exec(readFileSync('migrations/0002_muse_api.sql','utf8'));
  db.exec(readFileSync('migrations/0003_docs.sql','utf8'));
    assert.equal(db.prepare('SELECT drive FROM storage_usage').get().drive,12);
    const r=db.prepare('SELECT * FROM files WHERE deleted_at=10').get();
    assert.equal(r.original_path,'/旧夹/同名');
    assert.equal(r.trash_id,r.id);
    assert.equal(r.deleted_by,'admin');
    assert.equal(r.sha256,null);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally { db.close(); }
});
scenario('02 后台仅管理员管理，CSRF、一次显示与哈希存储',async s=>{
  const page=await s.web('/admin','GET',undefined,s.admin);
  assert.ok((await page.text()).includes('Muse 接驳'));
  await s.manage('POST',tokenPath,409);
  const status=await s.manage('GET',statusPath);
  assert.ok(status.token.created_at && !JSON.stringify(status).includes(s.token));
  assert.ok(s.one('SELECT token_hash FROM muse_tokens').token_hash===sha(s.token));
  await s.web(tokenPath,'DELETE',undefined,s.admin,403,{'X-Qiyun':'0'});
  await s.web(tokenPath,'DELETE',undefined,s.admin,403,{origin:'https://fictional.invalid'});
  const {code}=await (await s.web('/api/admin/invites','POST',{},s.admin)).json();
  const member={username:'虚构访客',password};
  await s.web('/api/register','POST',{...member,invite:code});
  const cookie=await s.login(member);
  for (const [path,method] of [[statusPath,'GET'],[tokenPath,'POST'],[tokenPath,'DELETE'],[tokenPath+'/rotate','POST']]) {
    await s.web(path,method,undefined,cookie,403);
    await s.web(path,method,undefined,null,401,{Authorization:'Bearer '+s.token});
  }
  await s.web('/api/drive','GET',undefined,null,401,{Authorization:'Bearer '+s.token});
});
scenario('03 统一 401，Cookie 无效，失败加严及普通频率限制',async s=>{
  const errors=[];
  for (const token of [null,'qiyun_muse_xxxx','invalid-test-token',null,'fake']) {
    const r=await s.api('GET','health',undefined,401,{token,headers:{cookie:s.admin}});
    errors.push(r.error);
  }
  assert.ok(errors.every(e=>e.code==='UNAUTHORIZED' && e.message===errors[0].message));
  await s.api('GET','health',undefined,429,{token:null});
  await s.get('health',429);
  const headers={'CF-Connecting-IP':'192.0.2.7'};
  for (let i=0;i<120;i++) await s.api('GET','health',undefined,200,{headers});
  await s.api('GET','health',undefined,429,{headers});
});
scenario('04 health、建夹、目录归属、分页排序搜索、旧网盘摘要与详情',async s=>{
  const health=await s.get('health');
  assert.equal(health.version,'1.3.3');
  assert.equal(health.capacity.remaining,8_000_000_000);
  assert.ok(!JSON.stringify(health).includes('B2_'));
  const root=await s.folder('散记');
  const sub=await s.folder('A',root);
  await s.folder('B',root);
  const page=await s.get('files?folder='+root+'&limit=1&order=desc');
  assert.equal(page.items[0].name,'B');
  assert.equal(page.more,true);
  assert.equal((await s.get('files?folder='+root+'&page=2&limit=1&order=desc')).items[0].id,sub);
  const {id}=await (await s.web('/api/drive/files?name=abc.txt&folder='+sub,'POST',payload,s.admin)).json();
  // 模拟迁移前未保存摘要的记录。
  s.env.DB.prepare('UPDATE files SET sha256=NULL WHERE id=?').bind(id).run();
  const r=await s.get(file(id));
  assert.equal(r.path,'/散记/A/abc.txt');
  assert.equal(r.sha256,sha(payload));
  assert.equal((await s.get('files?q=ABC')).items[0].id,id);
  assert.equal((await s.get('files?folder='+root+'&q=abc')).items.length,0);
  await s.get('files?folder='+id,404);
  await s.get(file(randomUUID()),404);
  const webJob=await (await s.web('/api/drive/uploads','POST',{name:'web',size:5},s.admin)).json();
  await s.post('uploads/init',{uploadId:webJob.uploadId},404);
  await s.post(finish(webJob.uploadId),{idempotencyKey:'web'},404);
  await s.web('/api/drive/uploads/'+webJob.uploadId,'DELETE',undefined,s.admin);
  await s.get('files?limit=101',400);
  await s.get('files?sort=unlisted',400);
});
scenario('05 预签名独立验签、过期、方法、对象、桶、长度和重放隔离',async s=>{
  const init=await s.post('uploads/init',dataFor('a.html'));
  const bad=async(url,method,body,headers,time)=>assert.equal((await s.bucket.direct(url,{method,body,headers,time})).status,403);
  await bad(init.url,'PUT',payload,{...init.headers,'content-type':'text/html'});
  await bad(init.url,'DELETE',payload,init.headers);
  await bad(init.url,'GET',payload,init.headers);
  await bad(init.url,'PUT',payload,init.headers,now()+610);
  await bad(init.url,'PUT',Buffer.from('short'),init.headers);
  const modified=new URL(init.url);
  modified.pathname='/qiyun-fictional/stage/'+randomUUID();
  await bad(modified,'PUT',payload,init.headers);
  await s.put(init);
  const {id}=await s.post(finish(init.uploadId),{idempotencyKey:'test-one'});
  await s.put(init,Buffer.alloc(payload.length));
  const read=await s.post(file(id)+'/download-url');
  assert.equal(read.expiresIn,600);
  const res=await s.bucket.direct(read.url);
  assert.equal(res.status,200);
  assert.equal(res.headers.get('content-disposition'),'attachment');
  assert.equal(res.headers.get('content-type'),'application/octet-stream');
  assert.equal(sha(Buffer.from(await res.arrayBuffer())),sha(payload));
  await bad(read.url,'DELETE');
  await bad(read.url,'GET',undefined,undefined,now()+601);
  await bad(read.url+'&versions=','GET');
  const other=new URL(read.url);
  other.pathname='/qiyun-fictional/';
  await bad(other,'GET');
  other.pathname='/qiyun-fictional/drive/'+randomUUID();
  await bad(other,'GET');
  await cleanup(s.env,now()+3601);
  s.verify();
});
scenario('06 完成时实际大小和 SHA-256 复核，幂等回执与空文件',async s=>{
  for (const mode of ['size','hash']) {
    const info=await s.post('uploads/init',dataFor('bad.bin'));
    await s.put(info,mode==='hash'?Buffer.alloc(payload.length):payload);
    if (mode==='size') {
      const stage=s.one('SELECT stage_key FROM uploads WHERE id=?',info.uploadId).stage_key;
      await s.bucket.put(stage,Buffer.from('wrong size'));
    }
    await s.post(finish(info.uploadId),{idempotencyKey:'bad'},422);
    assert.equal(s.usage(),0);
    assert.equal(s.bucket.versions.size,0);
  }
  const info=await s.post('uploads/init',dataFor('tiny.bin'));
  await s.put(info);
  const path=finish(info.uploadId);
  await s.post(path,{},400);
  const first=await s.api('POST',path,undefined,200,{headers:{'Idempotency-Key':'test-replay'}});
  const next=await s.post(path,{idempotencyKey:'test-replay'});
  assert.equal(first.id,next.id);
  assert.equal(first.size,payload.length);
  assert.equal(next.sha256,sha(payload));
  await s.post(path,{idempotencyKey:'other'},409);
  const again=await s.post('uploads/init',dataFor('another.bin'));
  await s.put(again);
  await s.post(finish(again.uploadId),{idempotencyKey:'test-replay'},409);
  await cleanup(s.env,now()+6*day+1);
  const empty=await s.upload('empty.bin',null,Buffer.alloc(0));
  assert.equal((await s.get(file(empty))).sha256,sha(''));
  assert.equal(s.usage(),payload.length);
  s.verify();
});
scenario('07 大文件分片续传、缺片拒绝、分片签名、合并与 Range',async s=>{
  const data=Buffer.concat([Buffer.alloc(PART,37),payload]);
  const init=await s.post('uploads/init',dataFor('large.bin',data));
  assert.equal(init.parts.length,2);
  await s.web('/api/drive/uploads/'+init.uploadId,'GET',undefined,s.admin,404);
  await s.put(init.parts[0],data.subarray(0,PART),200);
  await s.put({...init.parts[0],url:init.parts[0].url.replace('partNumber=1','partNumber=2')},data.subarray(0,PART),403);
  const path=finish(init.uploadId);
  await s.post(path,{idempotencyKey:'large'},409);
  const resumed=await s.post('uploads/init',{uploadId:init.uploadId});
  assert.deepEqual(resumed.uploaded,[1]);
  assert.equal(resumed.parts[0].partNumber,2);
  await s.put(resumed.parts[0],payload,200);
  const {id}=await s.post(path,{idempotencyKey:'large'});
  const read=await s.post(file(id)+'/download-url');
  assert.equal(read.size,data.length);
  assert.equal(read.sha256,sha(data));
  const tail=await s.bucket.direct(read.url,{headers:{range:'bytes='+PART+'-'}});
  assert.equal(tail.status,206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()),payload);
  assert.equal(sha(Buffer.from(await (await s.bucket.direct(read.url)).arrayBuffer())),sha(data));
  s.verify();
});
scenario('08 容量预检、入库复核、复制额度和回收站计量',async s=>{
  s.env.TEST_MAX_BYTES=String(payload.length+1);
  const info=await s.post('uploads/init',dataFor('pending'));
  await s.put(info);
  const id=await s.upload('a');
  await s.post('uploads/init',dataFor('b'),413);
  await s.post(finish(info.uploadId),{idempotencyKey:'quota'},413);
  await s.post(file(id)+'/copy',{name:'b'},413);
  await s.del(file(id));
  assert.equal((await s.get('health')).capacity.remaining,1);
  await s.post('uploads/init',dataFor('b'),413);
  await cleanup(s.env,now()+6*day+1);
  assert.equal(s.usage(),payload.length);
  s.verify();
});
scenario('09 名称校验、文件与目录同名、移动改名、禁止环和覆盖',async s=>{
  for (const name of ['','..','../a','/absolute','C:\\path','C:bad','x\u0000','a\u0085b','a\u202eb']) {
    await s.post('uploads/init',dataFor(name),400);
  }
  const a=await s.folder('a'),b=await s.folder('b',a);
  await s.post('folders',{name:'a'},409);
  await s.post('uploads/init',dataFor('a'),409);
  await s.api('PATCH',file(a),{parent:b},409);
  await s.api('PATCH',file(a),{parent:a},409);
  const id=await s.upload('x');
  const other=await s.upload('x',a);
  await s.post('folders',{name:'x'},409);
  await s.post(file(id)+'/copy',{parent:a},409);
  await s.api('PATCH',file(id),{parent:a},409);
  await s.api('PATCH',file(other),{name:'b'},409);
  await s.api('PATCH',file(id),{name:'new'});
  await s.api('PATCH',file(id),{parent:b});
  assert.equal((await s.get(file(id))).path,'/a/b/new');
  await s.api('PATCH',file(b),{parent:null,name:'z'});
  assert.equal((await s.get(file(id))).path,'/z/new');
  const pending=await s.post('uploads/init',dataFor('pending'));
  await s.put(pending);
  await s.folder('pending');
  await s.post(finish(pending.uploadId),{idempotencyKey:'collision'},409);
});
scenario('10 文件与目录递归复制，新 ID、独立本体及原有数据',async s=>{
  const root=await s.folder('原件'),sub=await s.folder('子夹',root);
  const id=await s.upload('a.bin',sub);
  await s.post(file(root)+'/copy',{name:'新夹',parent:sub},409);
  const copy=await s.post(file(root)+'/copy',{name:'副本'});
  assert.notEqual(copy.id,root);
  const other=(await s.get('files?q=a.bin')).items.find(r=>r.id!==id);
  assert.equal(other.path,'/副本/子夹/a.bin');
  assert.notEqual(s.key(other.id),s.key(id));
  const third=await s.post(file(id)+'/copy',{name:'第三份',parent:null});
  await s.del(file(id));
  assert.equal((await s.get(file(third.id))).sha256,sha(payload));
  assert.equal(s.usage(),payload.length*3);
  s.verify();
});
scenario('11 单文件分享、口令次数、详情脱敏、按文件关闭且不影响本体',async s=>{
  const dir=await s.folder('收藏'),id=await s.upload('一.txt',dir),other=await s.upload('二.txt');
  await s.post(file(dir)+'/share',{},404);
  const a=await s.post(file(id)+'/share',{password,max:1,seconds:300});
  const b=await s.post(file(id)+'/share',{});
  const c=await s.post(file(other)+'/share',{});
  const detail=await s.get(file(id));
  assert.equal(detail.shares.length,2);
  assert.ok(!JSON.stringify(detail).includes(a.path) && !JSON.stringify(detail).includes('password_hash'));
  const first=detail.shares.find(r=>r.id===a.id);
  assert.ok(first.protected && first.expiresAt>now() && first.max===1);
  await s.web(a.path,'POST',new URLSearchParams({password:'fake-wrong'}),null,403);
  const content=await s.web(a.path,'POST',new URLSearchParams({password}));
  assert.deepEqual(Buffer.from(await content.arrayBuffer()),payload);
  await s.web(a.path,'GET',undefined,null,410);
  await s.del(file(id)+'/share?shareId='+c.id,404);
  await s.del(file(id)+'/share');
  await s.web(b.path,'GET',undefined,null,410);
  await s.web(c.path);
  assert.equal(s.usage(),payload.length*2);
  s.verify();
});
scenario('12 文件进回收站保留本体和快照，分享失效、禁止普通访问、恢复后可下载',async s=>{
  const dir=await s.folder('日记'),id=await s.upload('今日.txt',dir),key=s.key(id);
  const link=await s.post(file(id)+'/share',{});
  const deleted=await s.del(file(id));
  assert.equal(s.usage(),payload.length);
  assert.ok(s.bucket.versions.has(key));
  await s.get(file(id),404);
  await s.web('/api/drive/files/'+id,'GET',undefined,s.admin,404);
  await s.web(link.path,'GET',undefined,null,410);
  await s.post(file(id)+'/download-url',undefined,404);
  await s.post(file(id)+'/share',{},404);
  await s.post(file(id)+'/copy',{name:'副本'},404);
  await s.api('PATCH',file(id),{name:'改变'},404);
  assert.equal((await s.get('files?q=今日')).items.length,0);
  await s.api('PATCH',file(dir),{name:'旧日'});
  const [trash]=(await s.get('trash')).items;
  assert.equal(trash.originalPath,'/日记/今日.txt');
  assert.equal(trash.source,'muse');
  assert.equal(trash.sha256,sha(payload));
  assert.equal(trash.purgeAfter,deleted.deletedAt+seven);
  await s.post(restore(id));
  await s.web(link.path,'GET',undefined,null,410);
  assert.equal((await s.get(file(id))).path,'/旧日/今日.txt');
  await s.post(file(id)+'/download-url');
  s.verify();
});
scenario('13 整树移除与完整恢复，保留独立删除批次，禁止操作已删子夹',async s=>{
  const root=await s.folder('山'),sub=await s.folder('水',root),leaf=await s.folder('云',sub);
  const id=await s.upload('a',leaf),prior=await s.upload('b',leaf);
  const link=await s.post(file(id)+'/share',{});
  await s.del(file(prior));
  await s.del(file(root));
  assert.equal((await s.get('files')).items.length,0);
  await s.get(file(sub),404);
  await s.get('files?folder='+leaf,404);
  await s.web('/api/drive?folder='+leaf,'GET',undefined,s.admin,404);
  await s.web('/api/drive/folders/'+leaf,'PATCH',{name:'虚构'},s.admin,404);
  await s.post('folders',{name:'重建',parent:sub},404);
  await s.web(link.path,'GET',undefined,null,410);
  await s.post(restore(id),undefined,404);
  const list=(await s.get('trash')).items;
  assert.equal(list.length,2);
  assert.equal(list.find(r=>r.id===root).size,payload.length);
  assert.equal(s.one('SELECT original_path FROM files WHERE id=?',id).original_path,'/山/水/云/a');
  assert.equal(s.usage(),payload.length*2);
  s.verify();
  await s.post(restore(root));
  assert.equal((await s.get(file(id))).path,'/山/水/云/a');
  assert.equal((await s.get('trash')).items[0].id,prior);
  await s.post(restore(prior));
  assert.equal((await s.get(file(prior))).parent,leaf);
  s.verify();
});
scenario('14 无永久删除、清空、策略、密钥或审计管理入口，时间不可改',async s=>{
  const id=await s.upload('a'),key=s.key(id);
  for (const name of ['permanent','force','purge']) {
    await s.del(file(id)+'?'+name+'=true',400);
    await s.api('DELETE',file(id),{[name]:true},400);
  }
  const {deletedAt}=await s.del(file(id));
  for (const path of ['trash','trash/'+id,'trash/'+id+'/purge',file(id)+'/purge','trash/empty','audit','token','admin/muse/token']) {
    await s.del(path,404);
  }
  for (const path of ['cleanup','trash/purge','token/rotate','admin','settings','audit','retention']) {
    await s.post(path,{},404);
  }
  for (const field of ['deleted_at','deletedAt','purgeAfter','retention','force','object_key','sha256']) {
    await s.api('PATCH',file(id),{[field]:0},400);
    await s.post(restore(id),{[field]:0},400);
  }
  await s.web('/api/drive/files/'+id+'/purge','DELETE',undefined,null,401,{Authorization:'Bearer '+s.token});
  assert.equal(s.one('SELECT deleted_at FROM files WHERE id=?',id).deleted_at,deletedAt);
  assert.ok(s.bucket.versions.has(key));
  assert.equal(s.usage(),payload.length);
});
scenario('15 文件及整树恢复冲突，父目录消失时恢复到专用目录，保留管理员彻删',async s=>{
  const root=await s.folder('原夹'),id=await s.upload('a',root);
  await s.del(file(id));
  const duplicate=await s.upload('a',root);
  await s.post(restore(id),undefined,409);
  assert.ok(s.bucket.versions.has(s.key(duplicate)));
  await s.del(file(root));
  const conflict=await s.folder('原夹');
  await s.post(restore(root),undefined,409);
  await s.get(file(duplicate),404);
  await s.web('/api/drive/folders/'+root+'/purge','DELETE',undefined,s.admin);
  assert.equal(s.key(duplicate),undefined);
  await s.post(restore(id));
  assert.equal((await s.get(file(id))).path,'/恢复的文件/a');
  await s.get(file(conflict));
  const old=await s.folder('空夹'),oldId=await s.upload('落叶',old);
  await s.web('/api/drive/files/'+oldId,'DELETE',undefined,s.admin);
  await s.web('/api/drive/folders/'+old,'DELETE',undefined,s.admin);
  const trashed=(await s.get('trash')).items;
  assert.ok(trashed.some(r=>r.id===old && r.source==='admin' && r.originalPath==='/空夹'));
  assert.ok(trashed.some(r=>r.id===oldId && r.source==='admin'));
  await s.post(restore(oldId));
  assert.equal((await s.get(file(oldId))).path,'/恢复的文件/落叶');
  s.verify();
});
scenario('16 严格超过 7 天才清除，历史版本、隐藏标记、分享、分片和元数据清净',async s=>{
  const root=await s.folder('树'),sub=await s.folder('枝',root);
  const id=await s.upload('叶',sub),key=s.key(id);
  await s.post(file(id)+'/share',{});
  const orphan=await s.bucket.createMultipartUpload(key);
  await orphan.uploadPart(1,payload);
  s.bucket.addVersion(key,Buffer.from('fictional-version'));
  s.bucket.addVersion(key,null);
  const neighbor=key+'-other';
  s.bucket.addVersion(neighbor,payload);
  const large=await s.post('uploads/init',{...dataFor('未完成',payload,sub),size:PART+payload.length});
  await s.put(large.parts[1],payload,200);
  const pending=await (await s.web('/api/drive/uploads','POST',{folder:sub,name:'旧任务',size:3},s.admin)).json();
  await s.web('/api/drive/uploads/'+pending.uploadId+'/1','PUT',Buffer.from('123'),s.admin);
  const deleted=await s.del(file(root));
  const original=s.one('SELECT deleted_at FROM folders WHERE id=?',root).deleted_at;
  assert.equal(deleted.deletedAt,original);
  for (const delta of [seven-1,seven]) {
    await cleanup(s.env,deleted.deletedAt+delta);
    assert.equal(s.bucket.versions.get(key).size,3);
    assert.equal(s.usage(),payload.length);
    assert.equal(s.one('SELECT COUNT(*) n FROM shares').n,1);
  }
  const time=deleted.deletedAt+seven+1;
  await cleanup(s.env,time);
  assert.equal(s.usage(),0);
  for (const table of ['folders','files','shares','uploads','parts','upload_receipts','staged_puts','trash_locks','garbage']) {
    assert.equal(s.one('SELECT COUNT(*) n FROM '+table).n,0,table);
  }
  assert.equal(s.bucket.jobs.size,0);
  assert.equal(s.bucket.versions.has(key),false);
  assert.ok(s.bucket.versions.has(neighbor));
  await s.bucket.delete(neighbor);
  const log=s.one("SELECT * FROM muse_audit WHERE action='auto_purge' AND file_id=?",id);
  assert.equal(log.result,'ok');
  assert.equal(log.deleted_at,deleted.deletedAt);
  assert.equal(log.created_at,time);
  const session=await s.login(profile);
  const admin=await (await s.web(statusPath,'GET',undefined,session)).json();
  assert.equal(admin.trash.lastPurge,time);
  s.verify();
});
scenario('17 失败保留占用、禁止部分恢复、漏跑补清、并发只清一次且有审计',async s=>{
  const root=await s.folder('重试');
  const ids=[await s.upload('文件甲',root),await s.upload('文件乙',root)];
  const other=await s.upload('独立');
  await s.post(file(ids[0])+'/share',{});
  const {deletedAt}=await s.del(file(root));
  const last=await s.del(file(other));
  const time=last.deletedAt+9*day;
  const keys=ids.map(s.key),remove=s.bucket.delete;
  let calls=0;
  s.bucket.delete=async key=>{
    if (keys.includes(key) && ++calls===2) throw Error('模拟存储故障');
    return remove(key);
  };
  await cleanup(s.env,time);
  assert.equal(s.usage(),payload.length*2);
  assert.equal(s.one('SELECT COUNT(*) n FROM shares').n,1);
  assert.equal(s.key(other),undefined);
  assert.equal(keys.filter(k=>s.bucket.versions.has(k)).length,1);
  await s.post(restore(root),undefined,409);
  let release,enter;
  const entered=new Promise(resolve=>{ enter=resolve; });
  const hold=new Promise(resolve=>{ release=resolve; });
  s.bucket.delete=async key=>{ if (keys.includes(key)) { calls++; enter(); await hold; } return remove(key); };
  const first=cleanup(s.env,time+3600);
  await entered;
  await s.post(restore(root),undefined,409);
  await cleanup(s.env,time+3600);
  release();
  await first;
  assert.equal(calls,3); // 第一轮成功的对象无需再删。
  assert.equal(s.usage(),0);
  for (const id of ids) {
    const audit=s.rows("SELECT * FROM muse_audit WHERE file_id=? AND action='auto_purge' ORDER BY created_at",id);
    assert.deepEqual(audit.map(r=>r.result),['failed','ok']);
    assert.ok(audit.every(r=>r.deleted_at===deletedAt && r.created_at>deletedAt+seven));
  }
  s.verify();
});
scenario('18 轮换旧钥匙立即失效、撤销后拒绝、可重新生成',async s=>{
  const rotate=await s.manage('POST',tokenPath+'/rotate');
  assert.ok(rotate.token && rotate.token!==s.token);
  await s.get('health',401);
  await s.api('GET','health',undefined,200,{token:rotate.token});
  const status=await s.manage('GET',statusPath);
  assert.ok(status.token.last_used_at);
  await s.manage('DELETE');
  await s.api('GET','health',undefined,401,{token:rotate.token});
  assert.ok((await s.manage('GET',statusPath)).token.revoked_at);
  const fresh=await s.manage('POST');
  await s.api('GET','health',undefined,200,{token:fresh.token});
  assert.equal(s.one('SELECT COUNT(*) n FROM muse_tokens WHERE revoked_at IS NULL').n,1);
});
scenario('19 审计覆盖、后台统计、无秘密或内容入日志、对象与元数据核对',async s=>{
  const dir=await s.folder('记录');
  const id=await s.upload('a.svg');
  await s.post(file(id)+'/download-url');
  await s.api('PATCH',file(id),{name:'x.svg'});
  await s.api('PATCH',file(id),{parent:dir});
  const link=await s.post(file(id)+'/share',{password});
  await s.del(file(id)+'/share');
  await s.del(file(id));
  const failed=await s.post(file(id)+'/download-url',undefined,404);
  const admin=await s.manage('GET',statusPath);
  assert.equal(admin.trash.count,1);
  assert.equal(admin.trash.bytes,payload.length);
  assert.ok(admin.recent.some(r=>r.request_id===failed.requestId && r.result==='NOT_FOUND'));
  await s.post(restore(id));
  const rows=s.rows('SELECT * FROM muse_audit');
  for (const name of ['upload_init','upload_complete','download','rename','move','share_create','share_close','trash','restore']) {
    assert.ok(rows.some(r=>r.action===name && r.file_id===id && r.result==='ok' && r.request_id && r.created_at),name);
  }
  const logs=JSON.stringify(rows);
  for (const text of [s.token,password,link.path.slice(3),payload.toString(),'X-Amz-','fictional-test-id',s.key(id)]) {
    assert.ok(!logs.includes(text));
  }
  s.verify();
});
