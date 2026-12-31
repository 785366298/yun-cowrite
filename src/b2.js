import { bytes, check, hex, MiB, Problem } from './core.js';

// B2 的 S3 兼容接口。只用服务端建立的对象路径，预签名不下发应用密钥。
const encode = text => encodeURIComponent(text).replace(/[!'()*]/g,
  ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
const sha = async data => hex(await crypto.subtle.digest('SHA-256',data));
async function mac(key, text) {
  const hmac = await crypto.subtle.importKey('raw',key,{ name:'HMAC',hash:'SHA-256' },false,['sign']);
  return crypto.subtle.sign('HMAC',hmac,bytes(text));
}
const encodeXML = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function value(xml, tag) {
  const part = xml.match(new RegExp('<'+tag+'>([^<]+)</'+tag+'>'))?.[1];
  check(part,502,'存储服务返回的数据不完整');
  return part.replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
}
async function readXML(res) {
  const xml = await res.text();
  check(!/<Error[\s>]/.test(xml),502,'存储操作未完成');
  return xml;
}
function objectPath(bucket, key) {
  return '/' + [bucket,...key.split('/')].map(encode).join('/');
}
export function b2Bucket(env, transport = fetch) {
  const { B2_REGION:region, B2_BUCKET:bucket, B2_KEY_ID:id, B2_APP_KEY:secret } = env;
  const endpoint = (env.B2_ENDPOINT || '').replace(/\/$/,'');
  function context(key) {
    check(id && secret && /^[a-z0-9-]+$/.test(region || '') && /^[A-Za-z0-9-]{6,63}$/.test(bucket || '') &&
      endpoint === 'https://s3.'+region+'.backblazeb2.com',503,'私有存储配置不完整');
    const stamp=new Date().toISOString().replace(/[-:]|\.\d{3}/g,'');
    const scope=stamp.slice(0,8)+'/'+region+'/s3/aws4_request';
    return {path:objectPath(bucket,key),stamp,scope,host:new URL(endpoint).host};
  }
  const queryString=query=>Object.entries(query).map(([k,v])=>encode(k)+'='+encode(v)).sort().join('&');
  // 一个请求内可能签发多片地址，日期和区域相同时复用派生密钥。
  let cachedScope,signingKey;
  async function signature({stamp,scope,path},method,qs,signed,payloadHash) {
    const keys=Object.keys(signed).sort();
    const names=keys.join(';');
    const block=keys.map(k=>k+':'+signed[k].trim().replace(/\s+/g,' ')+'\n').join('');
    const canonical=[method,path,qs,block,names,payloadHash].join('\n');
    const text=['AWS4-HMAC-SHA256',stamp,scope,await sha(bytes(canonical))].join('\n');
    if (cachedScope!==scope) {
      let signing=bytes('AWS4'+secret);
      for (const step of scope.split('/')) signing=await mac(signing,step);
      cachedScope=scope;
      signingKey=signing;
    }
    return hex(await mac(signingKey,text));
  }
  const attachment={'content-type':'application/octet-stream','content-disposition':'attachment'};
  // 只接受服务端分配的对象键。PUT 固定字节数和分片号，GET 只作附件下载。
  async function presign(method,key,{length,uploadId,partNumber,expires=600}={}) {
    const ctx=context(key);
    check(Number.isInteger(expires) && expires>0 && expires<=600);
    const headers={};
    const query={};
    if (method==='GET') {
      check(/^drive\/[a-f0-9-]{36}$/.test(key));
      query['response-content-disposition']='attachment';
      query['response-content-type']='application/octet-stream';
    } else {
      check(method==='PUT' && Number.isSafeInteger(length) && length>=0);
      headers['content-length']=String(length);
      if (uploadId) {
        check(/^drive\/[a-f0-9-]{36}$/.test(key) && Number.isInteger(partNumber) && partNumber>0);
        Object.assign(query,{uploadId,partNumber});
      } else {
        check(/^stage\/[a-f0-9-]{36}$/.test(key));
        Object.assign(headers,attachment);
      }
    }
    const signed={host:ctx.host,...headers};
    const qs=queryString({...query,'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Credential':id+'/'+ctx.scope,
      'X-Amz-Date':ctx.stamp,'X-Amz-Expires':expires,'X-Amz-SignedHeaders':Object.keys(signed).sort().join(';')});
    const sig=await signature(ctx,method,qs,signed,'UNSIGNED-PAYLOAD');
    return {url:endpoint+ctx.path+'?'+qs+'&X-Amz-Signature='+sig,method,headers,expiresIn:expires};
  }
  async function request(method,key,{query={},headers={},body,missing=false}={}) {
    const ctx=context(key);
    const {path,scope,stamp,host}=ctx;
    const qs=queryString(query);
    const payload=body == null ? new Uint8Array() :
      body instanceof Uint8Array ? body : await new Response(body).arrayBuffer();
    const payloadHash=await sha(payload);
    const signed={host,'x-amz-content-sha256':payloadHash,'x-amz-date':stamp,...headers};
    const names=Object.keys(signed).sort().join(';');
    const sig=await signature(ctx,method,qs,signed,payloadHash);
    delete signed.host;
    signed.authorization='AWS4-HMAC-SHA256 Credential='+id+'/'+scope+', SignedHeaders='+names+', Signature='+sig;
    const url=endpoint+path+(qs?'?'+qs:'');
    const res=await transport(url,{method,headers:signed,redirect:'manual',body:body==null?undefined:payload});
    if (missing && res.status===404) { await res.body?.cancel(); return null; }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Problem(502,'私有存储请求失败，请稍后重试');
    }
    return res;
  }
  const finish = async res => { await res.body?.cancel(); };
  function multipart(key,uploadId) {
    return {
      uploadId,
      async uploadPart(partNumber,body) {
        const res=await request('PUT',key,{query:{partNumber,uploadId},body});
        const etag=res.headers.get('etag');
        await finish(res);
        check(etag,502,'分片回执缺失');
        return {partNumber,etag};
      },
      async listParts() {
        // 全站上限 8 GB，8 MiB 分片至多 954 片。
        const xml=await readXML(await request('GET',key,{query:{uploadId,'max-parts':1000}}));
        check(value(xml,'IsTruncated')==='false',502,'分片清单不完整');
        return Array.from(xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g),m=>({
          partNumber:Number(value(m[1],'PartNumber')),etag:value(m[1],'ETag'),size:Number(value(m[1],'Size'))
        })).sort((a,b)=>a.partNumber-b.partNumber);
      },
      async complete(parts) {
        const body='<CompleteMultipartUpload>'+parts.map(({partNumber,etag})=>
          '<Part><PartNumber>'+partNumber+'</PartNumber><ETag>'+encodeXML(etag)+'</ETag></Part>').join('')+
          '</CompleteMultipartUpload>';
        const res=await request('POST',key,{query:{uploadId},headers:{'content-type':'application/xml'},body});
        value(await readXML(res),'ETag');
      },
      async abort() {
        const res=await request('DELETE',key,{query:{uploadId},missing:true});
        if (res) await finish(res);
      }
    };
  }
  async function create(key) {
    const res=await request('POST',key,{query:{uploads:''},headers:attachment});
    return multipart(key,value(await readXML(res),'UploadId'));
  }
  // HEAD 看不到隐藏标记和历史版本。逐页列出精确键，删除后从首页重查，直到确认为空。
  async function drain(key,uploads) {
    const tag=uploads?'ListMultipartUploadsResult':'ListVersionsResult';
    const pattern=uploads?/<Upload>([\s\S]*?)<\/Upload>/g:/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g;
    let previous;
    for (;;) {
      const xml=await readXML(await request('GET','',{query:{prefix:key,[uploads?'uploads':'versions']:''}}));
      check(xml.includes('</'+tag+'>'),502,'存储清单不完整');
      const truncated=value(xml,'IsTruncated');
      const all=Array.from(xml.matchAll(pattern),m=>m.at(-1));
      const starts=xml.match(uploads?/<Upload[\s>]/g:/<(?:Version|DeleteMarker)[\s>]/g);
      check(all.length===(starts?.length||0),502,'存储清单无法解析');
      const items=all.filter(item=>value(item,'Key')===key);
      if (!items.length) {
        check(truncated==='false',502,'存储清单未读完');
        return;
      }
      check(previous!==items[0],502,'存储版本仍未清除');
      previous=items[0];
      for (const item of items) {
        const query=uploads?{uploadId:value(item,'UploadId')}:{versionId:value(item,'VersionId')};
        const res=await request('DELETE',key,{query,missing:true});
        if (res) await finish(res);
      }
    }
  }
  async function remove(key) {
    await drain(key,true);
    await drain(key,false);
  }
  return {
    presign,
    async put(key,body) { await finish(await request('PUT',key,{body,headers:attachment})); },
    async get(key,{range}={}) {
      const headers=range ? {range:'bytes='+range.offset+'-'+(range.offset+range.length-1)} : {};
      const res=await request('GET',key,{headers,missing:true});
      if (!res) return null;
      const info=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
      if (range && (res.status!==206 || !info || Number(info[1])!==range.offset ||
          Number(info[2])!==range.offset+range.length-1)) {
        await finish(res);
        throw new Problem(502,'存储服务未返回请求的范围');
      }
      const size=Number(info?.[3] ?? res.headers.get('content-length'));
      return {size,body:res.body,arrayBuffer:()=>res.arrayBuffer()};
    },
    async delete(keys) {
      for (const key of [keys].flat()) await remove(key);
    },
    createMultipartUpload:create,
    resumeMultipartUpload:multipart,
    async copy(source,key,size) {
      const headers={'x-amz-copy-source':objectPath(bucket,source)};
      if (size<=4_000_000_000) {
        value(await readXML(await request('PUT',key,{headers})),'ETag');
        return;
      }
      const upload=await create(key);
      const span=512*MiB;
      try {
        const parts=[];
        for (let start=0;start<size;start+=span) {
          const partNumber=parts.length+1;
          const end=Math.min(size,start+span)-1;
          const res=await request('PUT',key,{query:{uploadId:upload.uploadId,partNumber},
            headers:{...headers,'x-amz-copy-source-range':'bytes='+start+'-'+end}});
          parts.push({partNumber,etag:value(await readXML(res),'ETag')});
        }
        await upload.complete(parts);
      } catch (e) {
        await upload.abort().catch(()=>{});
        throw e;
      }
    }
  };
}
