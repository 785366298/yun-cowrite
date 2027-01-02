import { withBucket } from '../src/bucket.js';
import { mockB2 } from './mock-s3.mjs';
// 补充测试适配器。只替换平台绑定，不替换业务代码或 SQL。
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

function sqlite() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(readFileSync('migrations/0001_init.sql','utf8'));
  db.exec(readFileSync('migrations/0002_muse_api.sql','utf8'));
  db.exec(readFileSync('migrations/0003_docs.sql','utf8'));
  db.exec(readFileSync('migrations/0004_doc_revamp.sql','utf8'));
  db.exec(readFileSync('migrations/0005_v2_reset_docs.sql','utf8'));
  return {
    prepare(query) {
      const stmt = db.prepare(query);
      return { bind(...args) {
        return {
          first: () => stmt.get(...args) ?? null,
          all: () => ({ results: stmt.all(...args) }),
          run: () => ({ meta: stmt.run(...args) })
        };
      } };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.run());
        db.exec('COMMIT');
        return results;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    verify(bucket) {
      const tables = ['sessions','invites','shares','muse_tokens'];
      for (const table of tables) {
        const count = db.prepare('SELECT COUNT(*) AS n FROM '+table+
          " WHERE length(token_hash)<>64 OR token_hash GLOB '*[^0-9a-f]*'").get().n;
        if (count) throw Error('令牌摘要格式错误');
      }
      const rows = db.prepare('SELECT password_hash,salt,iterations FROM users UNION ALL '+
        'SELECT password_hash,salt,iterations FROM shares WHERE password_hash IS NOT NULL').all();
      if (!rows.length || rows.some(r=> !/^[a-f0-9]{64}$/.test(r.password_hash) ||
        r.salt.length!==32 || r.iterations!==100000)) throw Error('口令存储格式错误');
      if (new Set(rows.map(r=>r.salt)).size!==rows.length) throw Error('盐值重复');
      if (db.prepare('SELECT 1 FROM uploads UNION ALL SELECT 1 FROM parts UNION ALL SELECT 1 FROM garbage').get()) {
        throw Error('未清理的上传任务或删除队列');
      }
      bucket.verify(db.prepare('SELECT object_key,size FROM files UNION ALL SELECT object_key,size FROM attachments').all());
    },
    close() {
      if (db.prepare('PRAGMA foreign_key_check').all().length) throw Error('外键异常');
      db.close();
    }
  };
}

export function inProcess(vars, useMemory=false) {
  const DB = sqlite();
  const origin = 'http://127.0.0.1:9876';
  const env = withBucket({ ...vars, DB, BUCKET: useMemory ? undefined : mockB2(), ASSETS: {
    fetch(req) {
      const path = new URL(req.url).pathname;
      const mime = { '/app.js':'text/javascript', '/style.css':'text/css', '/hills.svg':'image/svg+xml' }[path];
      if (!mime) return new Response(null,{ status:404 });
      return new Response(readFileSync('public'+path),{ headers:{ 'Content-Type':mime } });
    }
  } },new URL(origin));
  return {
    // 流式回归测试将原始 Request 和绑定传给 Worker，跳过 send 的长度补全。
    origin, env,
    async send(url, init) {
      const req = new Request(url,init);
      if (req.body) {
        const length = (await req.clone().arrayBuffer()).byteLength;
        req.headers.set('content-length',String(length));
      }
      return worker.fetch(req,env);
    },
    verify: () => DB.verify(env.BUCKET),
    close: () => DB.close()
  };
}
