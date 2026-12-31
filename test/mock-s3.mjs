// 模拟私有 S3。独立使用 Node HMAC 重算两种 SigV4，不发网络请求。
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { b2Bucket } from '../src/b2.js';

const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const sign = (key,msg) => createHmac('sha256',key).update(msg).digest();
const escape = v => encodeURIComponent(v).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
function valid(url,init,env,time,direct) {
  const h=new Headers(init.headers);
  const q=url.searchParams;
  if (url.origin!==env.B2_ENDPOINT) return false;
  const digest=direct?'UNSIGNED-PAYLOAD':checksum(Buffer.from(init.body || ''));
  const timestamp=direct?q.get('X-Amz-Date'):h.get('x-amz-date');
  if (!timestamp) return false;
  const scope=[timestamp.slice(0,8),env.B2_REGION,'s3','aws4_request'];
  const credential=env.B2_KEY_ID+'/'+scope.join('/');
  const actual=h.get('authorization');
  h.delete('authorization');
  h.set('host',url.host);
  let fields=Array.from(h.keys()).sort();
  if (direct) {
    const date=Date.parse(timestamp.replace(/^(....)(..)(..)T(..)(..)(..)Z$/,'$1-$2-$3T$4:$5:$6Z'))/1000;
    const expires=Number(q.get('X-Amz-Expires'));
    if (!Number.isFinite(date) || time<date || !(expires>0 && expires<=600) || time>=date+expires ||
        q.get('X-Amz-Algorithm')!=='AWS4-HMAC-SHA256' || q.get('X-Amz-Credential')!==credential ||
        fields.some(k=>k.startsWith('x-amz-'))) return false;
    fields=(q.get('X-Amz-SignedHeaders')||'').split(';');
    if (!fields.includes('host') || fields.some(k=>!h.has(k))) return false;
    if (init.method==='PUT' && (!fields.includes('content-length') ||
        Number(h.get('content-length'))!==init.body.byteLength)) return false;
  } else if (digest!==h.get('x-amz-content-sha256') || init.redirect!=='manual') return false;
  const headers=fields.map(field=>field+':'+h.get(field)).join('\n');
  const names=fields.join(';');
  const args=Array.from(q).filter(([k])=>k!=='X-Amz-Signature')
    .map(([k,v])=>escape(k)+'='+escape(v)).sort().join('&');
  const canonical=[init.method,url.pathname,args,headers,'',names,digest].join('\n');
  const text=['AWS4-HMAC-SHA256',timestamp,scope.join('/'),checksum(canonical)].join('\n');
  const signature=sign(scope.reduce(sign,'AWS4'+env.B2_APP_KEY),text).toString('hex');
  return direct ? q.getAll('X-Amz-Signature').length===1 && q.get('X-Amz-Signature')===signature :
    actual==='AWS4-HMAC-SHA256 Credential='+credential+', SignedHeaders='+names+', Signature='+signature;
}
export function mockB2() {
  const env={ B2_BUCKET:'qiyun-fictional',B2_REGION:'local-000',B2_ENDPOINT:'https://s3.local-000.backblazeb2.com',
    B2_KEY_ID:'fictional-test-id',B2_APP_KEY:'fake-'+randomBytes(32).toString('hex') };
  const versions=new Map(), jobs=new Map();
  const missing=()=>new Response(null,{status:404});
  const done=()=>new Response(null,{status:204});
  const prefix='/'+env.B2_BUCKET+'/';
  const addVersion=(key,data)=>{
    if (!versions.has(key)) versions.set(key,new Map());
    versions.get(key).set(randomUUID(),data);
  };
  const current=key=>Array.from(versions.get(key)?.values()||[]).at(-1);
  async function transport(endpoint,init,direct=false,time=Math.floor(Date.now()/1000)) {
    const url=new URL(endpoint);
    if (!valid(url,init,env,time,direct) || !url.pathname.startsWith(prefix)) return new Response(null,{status:403});
    const path=decodeURIComponent(url.pathname.slice(prefix.length));
    const {method,headers:h,body}=init;
    const q=url.searchParams;
    if (method==='GET' && !path && !direct) {
      const match=k=>k.startsWith(q.get('prefix'));
      let xml='<IsTruncated>false</IsTruncated>';
      if (q.has('versions')) {
        for (const [k,history] of versions) if (match(k)) for (const [id,data] of history) {
          const tag=data?'Version':'DeleteMarker';
          xml+='<'+tag+'><Key>'+k+'</Key><VersionId>'+id+'</VersionId></'+tag+'>';
        }
        return new Response('<ListVersionsResult>'+xml+'</ListVersionsResult>');
      }
      for (const [id,job] of jobs) if (match(job.path)) {
        xml+='<Upload><Key>'+job.path+'</Key><UploadId>'+id+'</UploadId></Upload>';
      }
      return new Response('<ListMultipartUploadsResult>'+xml+'</ListMultipartUploadsResult>');
    }
    if (method==='POST' && q.has('uploads')) {
      const uploadId=randomUUID();
      jobs.set(uploadId,{path,parts:new Map()});
      return new Response('<InitiateMultipartUploadResult><UploadId>'+uploadId+'</UploadId></InitiateMultipartUploadResult>');
    }
    if (q.has('uploadId')) {
      const id=q.get('uploadId'),job=jobs.get(id);
      if (job?.path!==path) return missing();
      if (method==='GET') {
        let xml='<IsTruncated>false</IsTruncated>';
        for (const [n,p] of job.parts) xml+='<Part><PartNumber>'+n+'</PartNumber><Size>'+p.data.length+
          '</Size><ETag>'+p.etag+'</ETag></Part>';
        return new Response('<ListPartsResult>'+xml+'</ListPartsResult>');
      }
      if (method==='PUT') {
        const etag='"'+randomUUID()+'"';
        job.parts.set(Number(q.get('partNumber')),{etag,data:Buffer.from(body)});
        return new Response(null,{headers:{etag}});
      }
      if (method==='POST') {
        const xml=Buffer.from(body).toString();
        const list=Array.from(xml.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g),
          m=>({n:Number(m[1]),etag:m[2].replaceAll('&quot;','"')}));
        if (!list.length || list.some(({n,etag},i)=>job.parts.get(n)?.etag!==etag ||
          (i<list.length-1 && job.parts.get(n).data.length<5*1024**2))) return new Response('<Error><Code>InvalidPart</Code></Error>');
        addVersion(path,Buffer.concat(list.map(({n})=>job.parts.get(n).data)));
        jobs.delete(id);
        return new Response('<CompleteMultipartUploadResult><ETag>"ok"</ETag></CompleteMultipartUploadResult>');
      }
      if (method==='DELETE') { jobs.delete(id); return done(); }
    }
    if (method==='PUT') {
      const source=h['x-amz-copy-source'];
      const item=source?current(source.slice(prefix.length)):body;
      if (!item) return missing();
      addVersion(path,Buffer.from(item));
      return source ? new Response('<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>') : done();
    }
    if (!versions.has(path)) return missing();
    if (method==='DELETE') {
      if (!versions.get(path).delete(q.get('versionId'))) return missing();
      if (!versions.get(path).size) versions.delete(path);
      return done();
    }
    const data=current(path);
    if (!data) return missing();
    if (method==='GET') {
      const range=/^bytes=(\d+)-(\d*)$/.exec(h.range);
      const start=Number(range?.[1]||0),end=Math.min(data.length-1,Number(range?.[2]||data.length-1));
      if (range && start>end) return new Response(null,{status:416});
      const headers={'content-length':String(end-start+1)};
      if (range) headers['content-range']='bytes '+start+'-'+end+'/'+data.length;
      for (const key of ['content-type','content-disposition']) {
        if (q.has('response-'+key)) headers[key]=q.get('response-'+key);
      }
      return new Response(data.subarray(start,end+1),{status:range?206:200,headers});
    }
    return new Response(null,{status:400});
  }
  return {
    ...b2Bucket(env,transport),versions,jobs,addVersion,
    direct(url,{method='GET',headers={},body=Buffer.alloc(0),time}={}) {
      return transport(url,{method,headers:Object.fromEntries(new Headers(headers)),body},true,time);
    },
    verify(rows) {
      if (jobs.size || versions.size!==rows.length || new Set(rows.map(r=>r.object_key)).size!==rows.length ||
          rows.some(r=>current(r.object_key)?.length!==r.size || versions.get(r.object_key).size!==1)) {
        throw Error('模拟 S3 与元数据不一致');
      }
    }
  };
}
