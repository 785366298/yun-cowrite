import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { random, uuid } from '../src/core.js';
import worker from '../src/index.js';
import { inProcess } from './local.mjs';

const { origin, env, send, close } = inProcess({ SETUP_TOKEN: random() });
after(close);
const account = { username: '虚构云朵', password: 'Fictional-Limits-A9!' };
let cookie, protectedPath, openPath;

before(async () => {
  async function post(path, data) {
    const headers = { origin, 'X-Qiyun': '1' };
    if (cookie) headers.cookie = cookie;
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    const res = await send(origin + path, { method: 'POST', headers, body });
    assert.equal(res.status, 200);
    return res;
  }
  await post('/api/setup', { ...account, token: env.SETUP_TOKEN });
  const login = await post('/api/login', account);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const file = await (await post('/api/drive/files?name=sample.txt', '示例内容')).json();
  const share = '/api/drive/files/' + file.id + '/share';
  protectedPath = (await (await post(share, { password: account.password })).json()).path;
  openPath = (await (await post(share, { max: 1 })).json()).path;
});

for (const [label, path, type, max, text] of [
  ['JSON', () => '/api/login', 'application/json', 32768, JSON.stringify(account)],
  ['分享表单', () => protectedPath, 'application/x-www-form-urlencoded', 4096,
    new URLSearchParams({ password: account.password }) + '&note=云']
]) {
  // JSON 尾部可有空白，表单尾部是无关字段。多字节字符使字符数小于字节数。
  const small = Buffer.from(text);
  const exact = Buffer.concat([small, Buffer.alloc(max - small.length, 32)]);
  const over = Buffer.concat([exact, Buffer.from(' ')]);

  async function submit(chunks, status, declared, expectedChunks = chunks.length) {
    let sent = 0, cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (sent === chunks.length) controller.close();
        else controller.enqueue(chunks[sent++]);
      },
      cancel() {
        cancelled = true;
        throw Error('模拟底层取消失败');
      }
    }, { highWaterMark: 0 }); // 禁止预取，便于检查是否读取了多余的分块。
    const headers = { origin, 'X-Qiyun': '1', 'Content-Type': type };
    if (declared !== undefined) headers['Content-Length'] = String(declared);
    const req = new Request(origin + path(), { method: 'POST', headers, body, duplex: 'half' });
    assert.equal(req.headers.get('content-length'), declared === undefined ? null : String(declared));
    const res = await worker.fetch(req, env);
    assert.equal(res.status, status);
    assert.equal(sent, expectedChunks);
    assert.equal(cancelled, status === 413);
    assert.equal(req.body.locked, false);
    if (status === 200 && type === 'application/json') assert.ok(res.headers.has('set-cookie'));
    if (status === 200 && type !== 'application/json') assert.equal(await res.text(), '示例内容');
  }

  test(label + ' 无长度头，实际多 1 字节', () => submit([over], 413));
  test(label + ' 分块累计超限后不再读取下一块', () =>
    submit([over.subarray(0, 100), over.subarray(100, max), over.subarray(max), small], 413, undefined, 3));
  test(label + ' 声明长度偏小仍按实际字节拒绝', () => submit([over], 413, 1));
  test(label + ' 声明超限时不拉取正文', () => submit([small], 413, max + 1, 0));
  test(label + ' 无长度头的小请求成功', () => submit([small], 200));
  test(label + ' 恰好达到上限且 UTF-8 字符跨块时成功', () => {
    const split = exact.indexOf('云') + 1;
    return submit([exact.subarray(0, split), exact.subarray(split)], 200);
  });
}

test('分享表单保留 multipart 边界和密码字段', async () => {
  const body = new FormData();
  body.set('password', account.password);
  const res = await worker.fetch(new Request(origin + protectedPath, { method: 'POST', headers: { origin }, body }), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '示例内容');
});

test('无密码分享拒绝超限请求，保留唯一一次下载机会', async () => {
  const download = body => worker.fetch(new Request(origin + openPath, { method: 'POST', headers: { origin }, body }), env);
  assert.equal((await download('x'.repeat(4097))).status, 413);
  const res = await download();
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '示例内容');
});

// 直接向 Worker 交付流，避免本地 send 自动补全长度。失败时连清理对象的操作也不应发生。
async function rejectUpload(path, declared, chunks, status, expectedChunks, extra = {}) {
  const headers = { origin, cookie, 'X-Qiyun': '1', ...extra };
  if (declared !== null) headers['Content-Length'] = String(declared);
  let sent = 0, cancelled = false, touched = false;
  const body = new ReadableStream({
    pull(c) {
      if (sent === chunks.length) return c.close();
      const next = chunks[sent++];
      if (next instanceof Error) c.error(next);
      else c.enqueue(next);
    },
    cancel() {
      cancelled = true;
      throw Error('模拟取消失败');
    }
  }, { highWaterMark: 0 });
  const method = path.startsWith('/api/drive/uploads/') ? 'PUT' : 'POST';
  const req = new Request(origin + path, { method, headers, body, duplex: 'half' });
  const bucket = new Proxy(env.BUCKET, {
    get(target, key) {
      touched = true;
      return target[key];
    }
  });
  const snapshot = () => env.DB.prepare('SELECT drive,board,(SELECT count(*) FROM posts) AS posts,' +
    '(SELECT count(*) FROM files) AS files,(SELECT count(*) FROM parts) AS parts FROM storage_usage').bind().first();
  const before = snapshot();
  const res = await worker.fetch(req, { ...env, BUCKET: bucket, TURNSTILE_BYPASS: '1' });
  assert.equal(res.status, status);
  assert.equal(sent, expectedChunks);
  if (sent > 0 && sent < chunks.length) assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(touched, false);
  assert.deepEqual(snapshot(), before);
}

const multipart = Buffer.from('--qiyun\r\nContent-Disposition: form-data; name="body"\r\n\r\n云\r\n--qiyun--\r\n');
const formHeaders = { 'Content-Type': 'multipart/form-data; boundary=qiyun' };
for (const [label, declared, chunked] of [
  ['缺少长度', null, false],
  ['非法长度', multipart.length + '.0', false],
  ['分块传输', null, true],
  ['分块传输同时声明长度', multipart.length, true]
]) {
  test('留言' + label + '在读流前拒绝', () =>
    rejectUpload('/api/board', declared, [multipart], 413, 0,
      chunked ? { ...formHeaders, 'Transfer-Encoding': 'chunked' } : formHeaders));
}
test('留言表单完整但短于声明时不发布', () =>
  rejectUpload('/api/board', multipart.length + 1, [multipart], 400, 1, formHeaders));
test('留言读足声明后还有数据，立即取消且不解析尾块', () =>
  rejectUpload('/api/board', multipart.length, [multipart, Buffer.of(1), Buffer.of(2)], 413, 2, formHeaders));

const direct = '/api/drive/files?name=test.bin';
test('直传短于声明时不写桶', () => rejectUpload(direct, 3, [Buffer.of(1, 2)], 400, 1));
test('直传声明为零但有内容时立即取消', () =>
  rejectUpload(direct, 0, [Buffer.of(1), Buffer.of(2)], 413, 1));
test('直传读足声明后流出错时不写桶', () =>
  rejectUpload(direct, 1, [Buffer.of(1), Error('模拟读取失败')], 400, 2));
test('分片声明不符或实长超出计划时不写桶且无回执', async () => {
  const headers = { origin, cookie, 'X-Qiyun': '1' };
  const start = await send(origin + '/api/drive/uploads', {
    method: 'POST', headers, body: JSON.stringify({ name: 'part.bin', size: 3 })
  });
  assert.equal(start.status, 200);
  const path = '/api/drive/uploads/' + (await start.json()).uploadId;
  try {
    await rejectUpload(path + '/1', 4, [Buffer.alloc(4)], 400, 0);
    await rejectUpload(path + '/1', 3, [Buffer.alloc(3), Buffer.of(4), Buffer.of(5)], 400, 2);
    assert.deepEqual((await (await send(origin + path, { headers })).json()).parts, []);
  } finally {
    assert.equal((await send(origin + path, { method: 'DELETE', headers })).status, 200);
  }
});

const board = query => send(origin + '/api/board' + query);
test('留言默认页和第二页保持每页 30 条、排序和翻页标记，最大页没有下一页', async () => {
  const { id } = env.DB.prepare('SELECT id FROM users').bind().first();
  const insert = env.DB.prepare('INSERT INTO posts(id,user_id,body,created_at) VALUES(?,?,?,?)');
  const add = n => insert.bind(uuid(), id, String(n), n).run();
  for (let i = 1; i <= 31; i++) add(i);
  const first = await (await board('')).json();
  assert.deepEqual(first.posts.map(p => p.body), Array.from({ length: 30 }, (_, i) => String(31 - i)));
  assert.equal(first.more, true);
  const second = await (await board('?page=2')).json();
  assert.deepEqual(second.posts.map(p => p.body), ['1']);
  assert.equal(second.more, false);
  for (let i = 32; i <= 30001; i++) add(i);
  const last = await (await board('?page=1000')).json();
  assert.equal(last.posts.length, 30);
  assert.equal(last.posts.at(-1).body, '2');
  assert.equal(last.more, false);
});

test('留言页码超限或不是正整数时返回 400', async () => {
  for (const page of [1001, 9999999, 0, -1, 1.5, 'abc']) {
    assert.equal((await board('?page=' + page)).status, 400);
  }
});
