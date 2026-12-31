import { body, check, json, Problem, uuid } from './core.js';
import { audit, authenticate } from './muse-auth.js';
import * as files from './muse-files.js';
import * as uploads from './muse-upload.js';
import { issue } from './shares.js';
import { usage } from './storage.js';
import { restoreTree } from './trash.js';
import * as docs from './docs.js';

async function health(c) {
  const capacity=await usage(c);
  return {status:'ok',authenticated:true,version:'1.3.3',
    capacity:{...capacity,remaining:Math.max(0,capacity.maximum-capacity.total)}};
}
const routes=[];
function route(method,path,action,fields,handler,query=[]) {
  const pattern=new RegExp('^/api/muse/'+path.replace(':id','([a-f0-9-]{36})')+'$');
  routes.push({method,pattern,action,fields,handler,query});
}
route('GET','health','health',[],health);
route('GET','files','list',[],files.listing,['folder','q','sort','order','page','limit']);
route('GET','files/:id','detail',[],files.detail);
route('POST','folders','mkdir',['name','parent'],(c,_,d)=>files.mkdir(c,d));
route('POST','uploads/init','upload_init',['name','folder','size','mime','sha256','uploadId','startPart'],
  (c,_,d)=>uploads.init(c,d));
route('POST','uploads/:id/complete','upload_complete',['idempotencyKey'],uploads.complete);
route('POST','files/:id/download-url','download',[],uploads.download);
route('PATCH','files/:id','edit',['name','parent'],files.edit);
route('POST','files/:id/copy','copy',['name','parent'],files.duplicate);
route('POST','files/:id/share','share_create',['password','seconds','max'],issue);
route('DELETE','files/:id/share','share_close',['shareId'],files.closeShare,['shareId']);
route('DELETE','files/:id','trash',[],files.remove);
route('GET','trash','trash_list',[],files.trash,['page','limit']);
route('POST','trash/:id/restore','restore',[],(c,id)=>restoreTree(c,id));
route('GET','docs','doc_list',[],c=>docs.museList(c));
route('GET','docs/:id','doc_get',[],docs.museGet);
route('PUT','docs/:id','doc_put',['title','body','baseVersion'],docs.musePut);

async function dispatch(c) {
  for (const r of routes) {
    if (c.req.method!==r.method) continue;
    const match=r.pattern.exec(c.url.pathname);
    if (!match) continue;
    c.action=r.action;
    c.fileId=match[1]||null;
    for (const k of c.url.searchParams.keys()) check(r.query.includes(k) && c.url.searchParams.getAll(k).length===1);
    const data=c.req.body ? (r.action==='doc_put' ? await docs.bigBody(c) : await body(c)) : {};
    check(Object.keys(data).every(k=>r.fields.includes(k)),400,'包含不支持的参数');
    return r.handler(c,match[1],data);
  }
  check(false,404,'接口不存在');
}
const codes={400:'BAD_REQUEST',401:'UNAUTHORIZED',403:'FORBIDDEN',404:'NOT_FOUND',409:'CONFLICT',
  413:'LIMIT_EXCEEDED',415:'UNSUPPORTED_TYPE',422:'INTEGRITY_ERROR',429:'RATE_LIMITED',
  500:'INTERNAL_ERROR',502:'STORAGE_ERROR',503:'UNAVAILABLE'};
function failure(err) {
  if (err instanceof Problem) return err;
  if (/constraint|inactive parent|cyclic move/i.test(err.message)) return new Problem(409,'名称冲突、目录无效或目标已变化');
  return new Problem(500,'服务暂时无法处理请求');
}
export async function muse(c) {
  c.requestId=uuid();
  c.action='authenticate';
  try {
    await authenticate(c);
    c.action='unknown';
    const data=await dispatch(c);
    await audit(c,c.action,'ok',c.fileId).run();
    return json({...data,requestId:c.requestId});
  } catch (err) {
    const {status,message}=failure(err);
    const code=codes[status]||'INTERNAL_ERROR';
    try { await audit(c,c.action,code,c.fileId).run(); } catch { /* 数据库故障时仍返回统一格式 */ }
    return json({error:{code,message},requestId:c.requestId},status,status===401?{'WWW-Authenticate':'Bearer'}:undefined);
  }
}
