import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

async function availablePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise(done => s.close(done));
  return port;
}
export async function wrangler(vars,r2=false) {
  const cli = resolve('node_modules/wrangler/bin/wrangler.js');
  if (!existsSync(cli)) throw Error('未安装工作区依赖 wrangler，无法启动真实本地 Worker');
  mkdirSync('.local',{ recursive:true });
  const dir = mkdtempSync(resolve('.local','integration-'));
  const state = join(dir,'state');
  // 独立副本隔离现有开发数据、.dev.vars 和 .env。敏感测试值只通过子进程环境传递。
  const env = { PATH:process.env.PATH, HOME:dir, TMPDIR:dir, XDG_CONFIG_HOME:dir,
    XDG_CACHE_HOME:dir, WRANGLER_SEND_METRICS:'false', CI:'1', WRANGLER_LOG:'none',
    WRANGLER_LOG_PATH:join(dir,'logs'), CLOUDFLARE_INCLUDE_PROCESS_ENV:'true' };
  let dev;
  async function close() {
    if (dev?.exitCode === null && !dev.signalCode) {
      dev.kill('SIGTERM');
      await Promise.race([once(dev,'exit'),wait(3000,undefined,{ref:false})]);
      if (dev.exitCode === null && !dev.signalCode) dev.kill('SIGKILL');
    }
    rmSync(dir,{recursive:true,force:true});
  }
  try {
    cpSync(r2?'wrangler.r2.toml':'wrangler.toml',join(dir,'wrangler.toml'));
    for (const name of ['migrations','src','public','package.json']) {
      cpSync(name,join(dir,name),{recursive:true});
    }
    const options = { env, cwd:dir, stdio:'ignore' };
    const port = await availablePort();
    let inspector = await availablePort();
    while (inspector === port) inspector = await availablePort();
    const migration = spawn(process.execPath,[cli,'d1','migrations','apply','qiyun-db','--local','--persist-to',state],options);
    const [code] = await once(migration,'exit');
    if (code !== 0) throw Error('Wrangler 本地 D1 迁移失败，退出码 '+code);
    console.log('本地 D1 迁移完成，启动 wrangler dev --local');
    dev = spawn(process.execPath,[cli,'dev','--local','--ip','127.0.0.1','--port',String(port),
      '--inspector-port',String(inspector),'--persist-to',state,'--log-level','none'],
      { ...options, env:{...env,...vars} });
    const origin = 'http://127.0.0.1:'+port;
    for (let i=0;i<160;i++) {
      if (dev.exitCode !== null) throw Error('本地 Worker 提前退出，退出码 '+dev.exitCode);
      try {
        const res = await fetch(origin+'/api/me',{signal:AbortSignal.timeout(800)});
        await res.body?.cancel();
        if (res.ok) return { origin, send:fetch, close };
      } catch { /* 等待本地进程就绪 */ }
      await wait(250);
    }
    throw Error('本地 Worker 未在时限内就绪');
  } catch (e) { await close(); throw e; }
}
