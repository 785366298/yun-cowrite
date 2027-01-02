import { b2Bucket } from '../src/b2.js';
import { randomBytes } from 'node:crypto';

import test from 'node:test';
import assert from 'node:assert/strict';
import { bypass, turnstile } from '../src/core.js';
import { ceilings, rangeOf } from '../src/storage.js';
import { inProcess } from './local.mjs';

test('真人验证已按用户拍板取消（只留限频），本机开关判定不变', async()=>{
  const url=new URL('http://127.0.0.1');
  for (const value of [1,true,'true','01',' 1','0',undefined]) {
    assert.equal(bypass({url,env:{TURNSTILE_BYPASS:value}}),false);
  }
  const env={TURNSTILE_BYPASS:'1'};
  assert.equal(bypass({url,env}),true);
  const remote={url:new URL('https://example.invalid'),env};
  assert.equal(bypass(remote),false);
  await turnstile(remote); // 2026-12-31 用户取消真人验证：不再拦截，防刷靠限频
});
test('未注入首次令牌时页面及 API 都保持关闭', async()=>{
  const worker=inProcess({});
  try {
    for (const [path,method] of [['/setup','GET'],['/api/setup','POST']]) {
      const res=await worker.send(worker.origin+path,{method,headers:{'X-Qiyun':'1'}});
      assert.equal(res.status,403);
    }
  } finally { worker.close(); }
});
test('容量测试变量只允许本机下调', ()=>{
  const env={TEST_MAX_BYTES:'120',TEST_WARN_BYTES:'90',TEST_MEMBER_BYTES:'10'};
  const remote=new URL('https://example.invalid');
  const url=new URL('http://localhost');
  const values={maximum:8000000000,warning:7500000000,perMember:500000000};
  assert.deepEqual(ceilings({url:remote,env}),values);
  assert.deepEqual(ceilings({url,env}),{maximum:120,warning:90,perMember:10});
  assert.deepEqual(ceilings({url,env:{TEST_MAX_BYTES:'9999999999'}}),values);
});
test('单段范围支持从中间到结尾、截断、后缀，拒绝无效区间', ()=>{
  assert.deepEqual(rangeOf('bytes=6-',10),{offset:6,length:4});
  assert.deepEqual(rangeOf('bytes=8-99',10),{offset:8,length:2});
  assert.deepEqual(rangeOf('bytes=-5',10),{offset:5,length:5});
  for (const range of ['bytes=4-1','bytes=-0','bytes=-','bytes=0-1,3-6','bytes=10-']) {
    assert.equal(rangeOf(range,10),null);
  }
});

function ephemeralConfig() {
  return { B2_BUCKET:'fictional-bucket', B2_REGION:'local-000',
    B2_ENDPOINT:'https://s3.local-000.backblazeb2.com',
    B2_KEY_ID:randomBytes(16).toString('hex'),B2_APP_KEY:randomBytes(32).toString('hex') };
}
test('B2 服务地址必须匹配配置的区域且使用 HTTPS',async()=>{
  const env=ephemeralConfig();
  let calls=0;
  for (const endpoint of ['https://example.invalid','http://s3.local-000.backblazeb2.com','https://s3.invalid.backblazeb2.com']) {
    const store=b2Bucket({...env,B2_ENDPOINT:endpoint},()=>{calls++;});
    await assert.rejects(store.get('drive/file'),{status:503});
  }
  assert.equal(calls,0);
});
test('B2 模拟 8 GB 桶内分段复制，字节范围连续且完整',async()=>{
  let next=0, completed=false;
  const total=8_000_000_000;
  const store=b2Bucket(ephemeralConfig(),async(url,init)=>{
    const query=new URL(url).searchParams;
    if (query.has('uploads')) return new Response('<UploadId>'+crypto.randomUUID()+'</UploadId>');
    if (init.method==='PUT') {
      assert.equal(init.headers['x-amz-copy-source'],'/fictional-bucket/drive/source');
      const m=/^bytes=(\d+)-(\d+)$/.exec(init.headers['x-amz-copy-source-range']);
      assert.equal(Number(m[1]),next);
      next=Number(m[2])+1;
    } else if (init.method==='POST') {
      const xml=new TextDecoder().decode(init.body);
      assert.equal(xml.match(/<Part>/g).length,15);
      completed=true;
    }
    return new Response('<ETag>"ok"</ETag>');
  });
  await store.copy('drive/source','board/destination',total);
  assert.equal(next,total);
  assert.ok(completed);
});
test('S3 返回 HTTP 200 内含错误时终止复制并取消分片',async()=>{
  let cancelled=false;
  const store=b2Bucket(ephemeralConfig(),async(url,init)=>{
    if (new URL(url).searchParams.has('uploads')) return new Response('<UploadId>'+crypto.randomUUID()+'</UploadId>');
    if (init.method==='DELETE') { cancelled=true; return new Response(null,{status:204}); }
    return new Response('<Error><Code>IncompleteBody</Code></Error>');
  });
  await assert.rejects(store.copy('drive/source','board/destination',4_000_000_001),{status:502});
  assert.ok(cancelled);
});
