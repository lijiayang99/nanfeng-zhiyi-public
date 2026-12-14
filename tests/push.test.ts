import { boot } from './helpers.ts';
import { createAccounts, tokenDigest } from '../apps/server/persistence/accounts.ts';
import { schema } from '../apps/server/persistence/schema.ts';
import { strict as assert } from 'node:assert';
import { createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { PGlite } from '@electric-sql/pglite';
import { createPush, pushSchema } from '../apps/server/push.ts';

const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic-device';
const apple = 'https://web.push.apple.com/synthetic-device';
const mozilla = 'https://updates.push.services.mozilla.com/wpush/v2/synthetic-device';

test('Web Push 仅发送签名空载荷，绑定当前设备会话并核验失效订阅', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE sessions(digest text PRIMARY KEY, user_id text, expires_at timestamptz);
    INSERT INTO sessions VALUES ('first','a',now()+interval '1 day'), ('second','b',now()+interval '1 day'),
      ('third','a',now()+interval '1 day'), ('expired','a',now()-interval '1 day');
    ${pushSchema}
    ${pushSchema}
  `);
  const sent: Array<{url: URL; init: RequestInit}> = [];
  let code = 201;
  const transport = async (url: URL, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(null, { status: code });
  };
  const push = createPush(db, transport);
  const initial = await push.status('first');
  assert.equal(initial.enabled, false);
  assert.deepEqual(Object.keys(initial).sort(), ['enabled', 'publicKey']);
  assert.equal((await createPush(db, transport).status('second')).publicKey, initial.publicKey);
  for (const bad of [null, 7, '', 'http://fcm.googleapis.com/fcm/send/abc', 'https://localhost/',
    'https://web.push.apple.com.evil.invalid/foo', 'https://example.com@web.push.apple.com/foo',
    'https://fcm.googleapis.com:1234/fcm/send/foo', 'https://fcm.googleapis.com/unknown',
    'https://fcm.googleapis.com/fcm/send/abc#fragment', endpoint + 'x'.repeat(2048)]) {
    assert.equal(await push.subscribe('first', bad), false);
  }
  assert.equal(await push.subscribe('expired', endpoint), false);
  assert.equal(await push.subscribe('absent', endpoint), false);
  assert.equal(await push.subscribe('first', endpoint), true);
  assert.equal(await push.subscribe('second', apple), true);
  await push.notify('a');
  assert.equal(sent.length, 1);
  const { url, init } = sent[0];
  assert.equal(url.href, endpoint);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.body, undefined);
  const headers = new Headers(init.headers);
  assert.equal(headers.get('ttl'), '120');
  const authorization = headers.get('authorization')!;
  const [token, key] = authorization.replace(/^vapid t=/, '').split(', k=');
  assert.equal(key, initial.publicKey);
  const [header, claims, signature] = token.split('.');
  const values = JSON.parse(Buffer.from(claims, 'base64url').toString());
  assert.deepEqual(Object.keys(values).sort(), ['aud', 'exp', 'sub']);
  assert.equal(values.aud, url.origin);
  assert.equal(values.sub, 'https://example.invalid/');
  assert.ok(values.exp > Date.now() / 1000 && values.exp < Date.now() / 1000 + 86400);
  const point = Buffer.from(key, 'base64url');
  assert.equal(point.length, 65);
  const publicKey = createPublicKey({ format: 'jwk', key: {
    crv: 'P-256', kty: 'EC', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
  assert.ok(verify('sha256', Buffer.from(header + '.' + claims), { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')));
  assert.equal(await push.subscribe('third', endpoint), true);
  assert.equal((await push.status('first')).enabled, false);
  await push.unsubscribe('third');
  await push.notify('a');
  assert.equal(sent.length, 1);
  assert.equal(await push.subscribe('first', mozilla), true);
  assert.equal(await push.testDevice('absent'),'expired');
  assert.equal(await push.testDevice('first'),'accepted');
  assert.equal(sent.at(-1)?.url.href,mozilla);
  assert.equal(sent.at(-1)?.init.body,undefined);
  assert.equal(new Headers(sent.at(-1)?.init.headers).get('topic'),'device-test');
  assert.equal((await push.status('first')).fingerprint?.length,64);
  code = 503;
  await push.notify('a');
  assert.equal((await push.status('first')).enabled, true);
  code = 410;
  await push.notify('a');
  assert.equal((await push.status('first')).enabled, false);
  assert.equal(await push.subscribe('first', mozilla), true);
  await db.exec("UPDATE sessions SET expires_at = now() WHERE digest = 'first'; DELETE FROM sessions WHERE digest = 'second';");
  assert.equal((await push.status('first')).enabled, false);
  assert.equal((await db.query("SELECT 1 FROM push_devices WHERE digest = 'second'")).rows.length, 0);
  await push.notify('a');
  await push.notify('b');
  assert.equal(sent.length, 5);
});

test('Service Worker 忽略输入正文，点击仅通知一个本站顶层窗口或打开首页', async () => {
  const source = await readFile(new URL('../apps/web/public/push-sw.js', import.meta.url), 'utf8');
  const events = new Map<string, (event: object) => void>();
  const shown: string[] = [];
  const actions: string[] = [];
  let open = false;
  const self = {
    addEventListener: (name: string, handler: (event: object) => void) => events.set(name, handler),
    registration: { showNotification: async (title: string, options: { body: string }) => shown.push(title + options.body) },
    location: { origin: 'https://local.invalid' },
    clients: {
      matchAll: async () => open ? [
        { frameType:'top-level', url:'https://other.invalid/', focus:()=>actions.push('other') },
        { frameType:'top-level', url:'https://local.invalid/api/room', focus:()=>actions.push('api') },
        { frameType:'nested', url:'https://local.invalid/', focus:()=>actions.push('nested') },
        { frameType:'top-level', url:'https://local.invalid/', focus:async()=>{throw Error('closed')} },
        { frameType:'top-level', url:'https://local.invalid/', focus:()=>actions.push('focus'),
          postMessage:(value:string)=>actions.push(value) },
        { frameType:'top-level', url:'https://local.invalid/', focus:()=>actions.push('spare') },
      ] : [],
      openWindow: (path: string) => actions.push(path),
    },
  };
  runInNewContext(source, { self, URL });
  for (const name of ['push', 'notificationclick', 'notificationclick']) {
    let completion: Promise<void> | undefined;
    events.get(name)!({ waitUntil: (task: Promise<void>) => { completion = task; },
      notification: { close() {} }, data: { text: () => '合成私聊正文' } });
    await completion;
    open = name === 'notificationclick';
  }
  assert.deepEqual(shown, ['南风知意你有一条新消息']);
  assert.deepEqual(actions, ['/', 'focus', 'nf:open-chat']);
});

test('关闭、退出、撤销或换号中断旧投递，旧过期回执不移除重绑', {timeout:20000}, async t=>{
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec(schema);
  const account=createAccounts(db);
  await account.seedDemo();
  const session=async(id:'a'|'b')=>tokenDigest((await account.pair(id,true)).token);
  const current=await session('a'),other=await session('b');
  const actions=['off','logout','revoke','move','expired','keep'] as const;
  const sessions=new Map<string,string>();
  const release=Promise.withResolvers<void>();
  const started=Promise.withResolvers<void>();
  const attempts:string[]=[];
  const push=createPush(db,async (url)=>{
    const key=url.pathname.slice(1);
    attempts.push(key);
    if(attempts.length===actions.length)started.resolve();
    await release.promise;
    return new Response(null,{status:attempts.filter(k=>k===key).length===1?(key==='expired'?410:503):201});
  });
  const path=(name:string)=>'https://web.push.apple.com/'+name;
  for(const key of actions){
    const digest=key==='keep'?current:await session(key==='revoke'?'b':'a');
    sessions.set(key,digest);
    assert.ok(await push.subscribe(digest,path(key)));
  }
  const before=Promise.all([push.notify('a'),push.notify('b')]);
  await started.promise;
  try {
    assert.deepEqual([...attempts].sort(),[...actions].sort());
    const removed=await account.revokeOthers(other);
    assert.deepEqual(removed,[sessions.get('revoke')]);
    await push.unsubscribe(sessions.get('off')!);
    await account.signOut(sessions.get('logout')!);
    assert.ok(await push.subscribe(other,path('move')));
    const replacement=await session('b');
    assert.ok(await push.subscribe(replacement,path('expired')));
    release.resolve();
    await before;
    assert.deepEqual(attempts.slice(actions.length),['keep']);
    assert.equal((await push.status(other)).enabled,true);
    assert.equal((await push.status(replacement)).enabled,true);
    assert.equal((await push.status(current)).enabled,true);
    await push.notify('a');
    assert.deepEqual(attempts.slice(actions.length),['keep','keep']);
    await push.notify('b');
    assert.deepEqual(attempts.slice(-2).sort(),['expired','move']);
  } finally {release.resolve();await before;}
});

test('旧客户端兼容，错误订阅版本不改动本机或另一台设备', async t=>{
  const app=await boot();
  t.after(()=>app.cleanup());
  const cookie=await app.login(app.accounts[0]);
  const other=await app.login(app.accounts[1]);
  const read=async(who=cookie)=>(await app.call('me/push',{cookie:who})).body as {enabled:boolean;revision?:string};
  const send=async(method:string,input?:unknown,who=cookie)=>(await app.call('me/push',{cookie:who,method,input})).status;
  assert.equal(await send('PUT',{endpoint}),200);
  const first=await read();
  assert.ok(first.revision);
  assert.equal(await send('PUT',{endpoint:apple,revision:null},other),200);
  const second=await read(other);
  assert.ok(second.revision);
  assert.equal(await send('DELETE',{revision:second.revision}),409);
  assert.equal(await send('DELETE',{revision:null}),400);
  assert.equal(await send('DELETE',{}),400);
  assert.equal(await send('PUT',{endpoint:apple,revision:'invalid'}),400);
  assert.equal(await send('PUT',{endpoint:apple,revision:null}),409);
  assert.deepEqual(await read(),first);
  assert.equal(await send('PUT',{endpoint,revision:first.revision}),200);
  const updated=await read();
  assert.notEqual(first.revision,updated.revision);
  assert.equal(await send('DELETE',{revision:first.revision}),409);
  assert.equal(await send('PUT',{endpoint:apple,revision:first.revision}),409);
  assert.deepEqual(await read(),updated);
  assert.deepEqual(await read(other),second);
  assert.equal(await send('DELETE',{revision:updated.revision}),200);
  assert.equal(await send('PUT',{endpoint,revision:updated.revision}),409);
  assert.equal((await read()).enabled,false);
  assert.equal(await send('PUT',{endpoint,revision:null}),200);
  assert.equal(await send('DELETE'),200);
  assert.equal(await send('DELETE'),200);
  assert.equal((await read()).enabled,false);
});
