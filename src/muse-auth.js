import { timingSafeEqual } from 'node:crypto';
import { all, bytes, check, hash, ip, json, limit, now, one, random, run, sql, uuid } from './core.js';

export function audit(c,action,result,id=null) {
  return sql(c,`INSERT INTO muse_audit(id,request_id,action,file_id,result,created_at)
    VALUES(?,?,?,?,?,?)`,uuid(),c.requestId,action,id,result,now());
}

// 只从已通过管理员会话和 CSRF 校验的路由调用。
export async function manage(c) {
  c.requestId=uuid();
  const method=c.req.method;
  const current=await one(c,'SELECT id FROM muse_tokens WHERE revoked_at IS NULL');
  const rotate=method==='POST' && c.url.pathname.endsWith('/rotate');
  const revoke=method==='DELETE';
  check(rotate || revoke ? !!current : !current,409,'钥匙状态已变化，请刷新后重试');
  const time=now();
  const batch=[];
  if (current) batch.push(sql(c,'UPDATE muse_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL',time,current.id));
  let token;
  if (!revoke) {
    token='qiyun_muse_'+random();
    batch.push(sql(c,'INSERT INTO muse_tokens(id,token_hash,created_at) SELECT ?,?,?'+
      (rotate?' WHERE changes()=1':''),uuid(),await hash(token),time));
  }
  const action=revoke?'token_revoke':rotate?'token_rotate':'token_create';
  batch.push(sql(c,`INSERT INTO muse_audit(id,request_id,action,result,created_at)
    SELECT ?,?,?,'ok',? WHERE changes()=1`,uuid(),c.requestId,action,time));
  const result=await c.env.DB.batch(batch);
  check(result.at(-2).meta.changes,409,'钥匙状态已变化，请刷新后重试');
  return json({ok:true,token});
}

export async function status(c) {
  const token=await one(c,`SELECT created_at,last_used_at,revoked_at FROM muse_tokens
    ORDER BY created_at DESC,rowid DESC LIMIT 1`);
  const recent=await all(c,`SELECT action,file_id,result,created_at,request_id FROM muse_audit
    ORDER BY created_at DESC,rowid DESC LIMIT 15`);
  const trash=await one(c,`SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS bytes,
    (SELECT MAX(created_at) FROM muse_audit WHERE action='auto_purge' AND result='ok') AS lastPurge
    FROM drive_entries WHERE deleted_at IS NOT NULL`);
  return json({token,recent,trash});
}

export async function authenticate(c) {
  await limit(c,'muse:ip:'+ip(c),120,60);
  const scope='muse:failed:'+ip(c);
  const failures=await hash(scope);
  const blocked=await one(c,'SELECT hits FROM rate_limits WHERE scope_hash=? AND expires_at>?',failures,now());
  check(!blocked || blocked.hits<=5,429,'操作过于频繁，请稍后再试');
  const raw=/^Bearer (qiyun_muse_[0-9a-f]{64})$/i.exec(c.req.headers.get('authorization')||'')?.[1];
  const active=await one(c,'SELECT id,token_hash FROM muse_tokens WHERE revoked_at IS NULL');
  const valid=timingSafeEqual(bytes(await hash(raw||'')),bytes(active?.token_hash||'0'.repeat(64)));
  if (!valid || !raw || !active) {
    await limit(c,scope,5,600);
    check(false,401,'身份验证失败');
  }
  await limit(c,'muse:token:'+active.id,240,60);
  const used=await run(c,'UPDATE muse_tokens SET last_used_at=? WHERE id=? AND revoked_at IS NULL',now(),active.id);
  check(used.meta.changes,401,'身份验证失败');
  if (blocked) await run(c,'DELETE FROM rate_limits WHERE scope_hash=?',failures);
}
