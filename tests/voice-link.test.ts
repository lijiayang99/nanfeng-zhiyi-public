import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { openVoiceLink, VoiceLinkBusy, VoiceLinkUnavailable } from '../apps/server/voice-link.ts';

const hello = 'NFVOICE3\n';
const computer = generateKeyPairSync('ed25519');
const pin = () => computer.publicKey;
const clip = { audio: Buffer.from('synthetic voice only'), mime: 'audio/webm' };
const signal = () => new AbortController().signal;
const limit = {timeout:15_000, skip:process.platform !== 'linux' || process.getuid?.() === 0};

async function directory(t:TestContext) {
  const runtime = await mkdtemp(join(tmpdir(),'v'));
  t.after(() => rm(runtime,{force:true,recursive:true}));
  return {runtime,path:join(runtime,'voice.sock')};
}
async function until(done:()=>boolean) {
  for (let n=0;n<250;n++) {
    if (done()) return;
    await wait(4);
  }
  assert.fail('state did not change');
}
async function read(socket:Socket, length:number) {
  const parts:Buffer[] = [];
  let remaining = length;
  while (remaining > 0) {
    const part = socket.read(Math.min(remaining,socket.readableLength || 1)) as Buffer | null;
    if (!part) {
      assert.equal(socket.destroyed,false);
      await once(socket,'readable');
      continue;
    }
    parts.push(part);
    remaining -= part.length;
  }
  return Buffer.concat(parts);
}
function result(nonce:Buffer,text:string | Buffer, code=0x54) {
  const body = Buffer.from(text);
  const header = Buffer.alloc(21);
  header[0]=code;
  nonce.copy(header,1);
  header.writeUInt32BE(body.length,17);
  return Buffer.concat([header,body]);
}
async function ping(socket:Socket,key=computer.privateKey) {
  const request = await read(socket,17);
  assert.equal(request[0],0x50);
  request[0]=0x41;
  const signature = sign(null,Buffer.concat([Buffer.from('NFVOICE3/ack\n'),request.subarray(1)]),key);
  return Buffer.concat([request,signature]);
}
function receipt(ack:Buffer) {
  return Buffer.concat([Buffer.from([0x52]),ack.subarray(1,17)]);
}
async function confirm(socket:Socket,ack:Buffer) {
  const ready = receipt(ack);
  socket.write(ready.subarray(0,4));
  await wait(1);
  socket.write(ready.subarray(4));
  assert.deepEqual(await read(socket,17),Buffer.concat([Buffer.from([0x47]),ack.subarray(1,17)]));
}
async function audio(socket:Socket, ack:Buffer, bytes:Buffer, type=1, approve=true) {
  socket.write(ack.subarray(0,2));
  await wait(1);
  socket.write(ack.subarray(2));
  const header = await read(socket,22);
  assert.equal(header[0],0x56);
  assert.deepEqual(header.subarray(1,17),ack.subarray(1,17));
  assert.equal(header[17],type);
  assert.equal(header.readUInt32BE(18),bytes.length);
  assert.deepEqual(await read(socket,bytes.length),bytes);
  if (approve) await confirm(socket,ack);
}
async function fixture(t:TestContext,publicPin:()=>KeyObject|undefined=pin) {
  const {runtime,path} = await directory(t);
  const link = await openVoiceLink(runtime,publicPin);
  t.after(link.close);
  async function connect(greet=true) {
    const socket = createConnection({path});
    socket.on('error',()=>{});
    t.after(()=>{socket.destroy();});
    await once(socket,'connect');
    if (greet) {
      socket.write(hello.slice(0,4));
      await wait(1);
      socket.write(hello.slice(4));
      await until(link.available);
    }
    return socket;
  }
  return {runtime,path,link,connect};
}

test('只允许私有同属主目录，拒绝符号链接、已有文件、重复监听和替换后的端点',limit,async t=>{
  const {runtime,path} = await directory(t);
  await chmod(runtime,0o750);
  await assert.rejects(openVoiceLink(runtime,pin), VoiceLinkUnavailable);
  await chmod(runtime,0o700);
  await symlink(runtime,join(runtime,'alias'));
  await assert.rejects(openVoiceLink(join(runtime,'alias'),pin),VoiceLinkUnavailable);
  await symlink('alias',path);
  await assert.rejects(openVoiceLink(runtime,pin),VoiceLinkUnavailable);
  assert.ok((await lstat(path)).isSymbolicLink());
  await unlink(path);
  await writeFile(path,'existing');
  await assert.rejects(openVoiceLink(runtime,pin),VoiceLinkUnavailable);
  assert.equal(await readFile(path,'utf8'),'existing');
  await unlink(path);
  const pair = await Promise.allSettled([openVoiceLink(runtime,pin),openVoiceLink(runtime,pin)]);
  const winner = pair.find(r=>r.status==='fulfilled');
  assert.ok(winner);
  const link = winner.value;
  t.after(link.close);
  assert.equal(pair.filter(r=>r.status==='rejected').length,1);
  const info = await lstat(path);
  assert.ok(info.isSocket());
  assert.equal(info.uid,process.getuid?.());
  assert.equal(info.mode&0o7777,0o600);
  assert.equal(info.nlink,1);
  await assert.rejects(openVoiceLink(runtime,pin),VoiceLinkUnavailable);
  const peer = createConnection(path);
  peer.on('error',()=>{});
  t.after(()=>{peer.destroy();});
  peer.write(hello);
  await until(link.available);
  await unlink(path);
  await writeFile(path,'replacement');
  assert.equal(link.available(),false);
  await assert.rejects(link.transcribe(clip,signal()),VoiceLinkUnavailable);
  link.close();
  link.close();
  assert.equal(await readFile(path,'utf8'),'replacement');
});

test('握手、单连接无排队、多笔随机挑战、三种封装、分段中文响应和业务失败后复用',limit,async t=>{
  const {link,connect,runtime} = await fixture(t);
  assert.equal(link.available(),false);
  await assert.rejects(link.transcribe(clip,signal()),VoiceLinkUnavailable);
  const socket = await connect();
  const other = await connect(false);
  other.resume();
  await until(()=>other.destroyed);
  assert.equal(link.available(),true);
  const seen = new Set<string>();
  for (const [mime,type,reply] of [['audio/webm',1,''],['audio/mp4',2,'合成，第二次'],['audio/ogg',3,'第三次']] as const) {
    const pending = link.transcribe({...clip,mime},signal());
    const ack = await ping(socket);
    const nonce = ack.subarray(1,17);
    seen.add(nonce.toString('hex'));
    assert.equal(link.available(),true);
    await assert.rejects(link.transcribe(clip,signal()),VoiceLinkBusy);
    assert.equal(socket.readableLength,0);
    await audio(socket,ack,clip.audio,type);
    const data = result(nonce,reply,reply ? 0x54 : 0x45);
    if (reply) {
      socket.write(data.subarray(0,5));
      await wait(1);
      socket.write(data.subarray(5,22));
      await wait(1);
      socket.write(data.subarray(22));
      assert.equal(await pending,reply);
    } else {
      socket.write(data);
      await assert.rejects(pending,/recognition_failed/);
    }
  }
  assert.equal(seen.size,3);
  assert.deepEqual(await readdir(runtime),['voice.sock']);
  link.close();
  assert.equal(link.available(),false);
  assert.deepEqual(await readdir(runtime),[]);
});

test('输入受限，8 MiB 音频在背压下按原样发送，结果和挑战不重放',limit,async t=>{
  const {link,connect} = await fixture(t);
  const socket = await connect();
  for (const input of [{...clip,mime:'audio/wav'},{...clip,audio:Buffer.alloc(0)},{...clip,audio:Buffer.alloc(8*1024*1024+1)}]) {
    await assert.rejects(link.transcribe(input,signal()),/invalid_audio/);
  }
  const bytes = Buffer.alloc(8*1024*1024,37);
  bytes[bytes.length-1]=61;
  const pending = link.transcribe({...clip,audio:bytes},signal());
  const ack = await ping(socket);
  await audio(socket,ack,bytes);
  socket.write(result(ack.subarray(1,17),'测'.repeat(4000)));
  assert.equal((await pending).length,4000);
  const retry = link.transcribe(clip,signal());
  assert.notDeepEqual(await ping(socket),ack);
  socket.write(ack);
  await assert.rejects(retry,VoiceLinkUnavailable);
  assert.equal(link.available(),false);
  const fresh = await connect();
  await wait(5);
  assert.equal(fresh.readableLength,0);
});

test('错误问候、错误挑战和损坏文本只断开当前连接，不保留待发任务',limit,async t=>{
  const {link,connect} = await fixture(t);
  for (const greeting of [hello+'!', 'NFVOICE2\n', 'NFVOICE1\n']) {
    const malformed = await connect(false);
    malformed.write(greeting);
    malformed.resume();
    await until(()=>malformed.destroyed);
    assert.equal(link.available(),false);
  }
  for (const fault of ['extra','nonce','type','size','empty','utf8','control','long','trailing','error']) {
    const socket = await connect();
    const pending = link.transcribe(clip,signal());
    const ack = await ping(socket);
    if (fault==='extra') socket.write(Buffer.concat([ack,Buffer.from([0])]));
    else {
      await audio(socket,ack,clip.audio);
      const raw = fault==='utf8' ? Buffer.from([0xc3,0x28]) : fault==='control' ? '\0' :
        fault==='long' ? 'a'.repeat(4001) : fault==='empty' ? '' : 'abc';
      const response = result(ack.subarray(1,17),raw);
      if (fault==='nonce') response[2]^=1;
      if (fault==='type') response[0]=0;
      if (fault==='size') response.writeUInt32BE(16001,17);
      if (fault==='error') response[0]=0x45;
      socket.write(fault==='trailing' ? Buffer.concat([response,response]) : response);
    }
    await assert.rejects(pending,VoiceLinkUnavailable);
    assert.equal(link.available(),false);
    socket.resume();
    await until(()=>socket.destroyed);
    if (fault==='extra') assert.equal(socket.bytesRead,17);
  }
});

test('回执前取消不发送音频，处理时断线、取消或服务关闭立即结束，绝不自动重投',limit,async t=>{
  const {link,connect} = await fixture(t);
  for (const action of ['early','disconnect','abort','close']) {
    const socket = await connect();
    const client = new AbortController();
    const pending = link.transcribe(clip,client.signal);
    const ack = await ping(socket);
    if (action === 'early') {
      socket.write(ack);
      client.abort();
    } else {
      await audio(socket,ack,clip.audio);
      if (action==='close') link.close();
      else if (action==='disconnect') socket.destroy();
      else client.abort();
    }
    if (client.signal.aborted) await assert.rejects(pending,{name:'AbortError'});
    else await assert.rejects(pending,VoiceLinkUnavailable);
    socket.resume();
    await until(()=>socket.destroyed);
    assert.equal(link.available(),false);
    if (action==='early') assert.equal(socket.bytesRead,17);
  }
  await assert.rejects(link.transcribe(clip,signal()),VoiceLinkUnavailable);
});

test('静默握手和挑战最多两秒，完整任务最多十二秒，分段发送不延长截止时间',limit,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {link,connect} = await fixture(t);
  const silent = await connect(false);
  silent.resume();
  t.mock.timers.tick(2000);
  await until(()=>silent.destroyed);
  for (const phase of ['ack','receipt','result']) {
    const socket = await connect();
    const pending = link.transcribe(clip,signal());
    const ack = await ping(socket);
    if (phase==='ack') socket.write(ack.subarray(0,17));
    if (phase==='receipt') await audio(socket,ack,clip.audio,1,false);
    if (phase==='result') {
      await audio(socket,ack,clip.audio);
      socket.write(result(ack.subarray(1,17),'late').subarray(0,4));
    }
    t.mock.timers.tick(phase==='ack'?2000:12000);
    await assert.rejects(pending,VoiceLinkUnavailable);
    assert.equal(link.available(),false);
    socket.resume();
    await until(()=>socket.destroyed);
  }
});

test('无公钥、错误密钥类型、回调异常、伪造签名和不同签名域均不发送音频',limit,async t=>{
  const other = generateKeyPairSync('ed25519');
  const wrongType = generateKeyPairSync('x25519');
  let readPin:()=>KeyObject|undefined = pin;
  const {link,connect} = await fixture(t,()=>readPin());
  for (const reason of ['missing','private','wrongType','throws','forged','modified','domain']) {
    const socket = await connect();
    readPin = () => {
      if (reason==='missing') return;
      if (reason==='private') return computer.privateKey;
      if (reason==='wrongType') return wrongType.publicKey;
      if (reason==='throws') throw Error('synthetic private diagnostic');
      return computer.publicKey;
    };
    const pending = link.transcribe(clip,signal());
    const ack = await ping(socket,reason==='forged'?other.privateKey:computer.privateKey);
    if (reason==='modified') ack[80]^=1;
    if (reason==='domain') sign(null,ack.subarray(1,17),computer.privateKey).copy(ack,17);
    socket.write(ack);
    await assert.rejects(pending,VoiceLinkUnavailable);
    socket.resume();
    await until(()=>socket.destroyed);
    assert.equal(socket.bytesRead,17);
    assert.equal(link.available(),false);
  }
});

test('仅在收到完整回执时取当前公钥，每笔重新验证，旧签名不能移植到新挑战',limit,async t=>{
  const replacement = generateKeyPairSync('ed25519');
  let selected = computer.publicKey, lookups = 0;
  const {link,connect} = await fixture(t,()=>{ ++lookups; return selected; });
  const socket = await connect();
  const first = link.transcribe(clip,signal());
  const ack = await ping(socket,replacement.privateKey);
  socket.write(ack.subarray(0,80));
  await wait(10);
  assert.equal(lookups,0);
  assert.equal(socket.bytesRead,17);
  selected = replacement.publicKey;
  socket.write(ack.subarray(80));
  const header = await read(socket,22);
  assert.equal(header[0],0x56);
  assert.deepEqual(await read(socket,clip.audio.length),clip.audio);
  await confirm(socket,ack);
  socket.write(result(ack.subarray(1,17),'已轮换'));
  assert.equal(await first,'已轮换');
  assert.equal(lookups,2);

  const before = socket.bytesRead;
  const next = link.transcribe(clip,signal());
  const nextAck = await ping(socket,replacement.privateKey);
  selected = computer.publicKey;
  socket.write(nextAck);
  await assert.rejects(next,VoiceLinkUnavailable);
  socket.resume();
  await until(()=>socket.destroyed);
  assert.equal(lookups,3);
  assert.equal(socket.bytesRead,before+17);

  const fresh = await connect();
  selected = replacement.publicKey;
  const replay = link.transcribe(clip,signal());
  const challenge = await ping(fresh,replacement.privateKey);
  assert.notDeepEqual(ack.subarray(1,17),challenge.subarray(1,17));
  ack.copy(challenge,17,17);
  fresh.write(challenge);
  await assert.rejects(replay,VoiceLinkUnavailable);
  fresh.resume();
  await until(()=>fresh.destroyed);
  assert.equal(lookups,4);
  assert.equal(fresh.bytesRead,17);
});

test('读取公钥期间被取消，即便签名有效也不会交付音频',limit,async t=>{
  const controller = new AbortController();
  const {link,connect} = await fixture(t,()=>{
    controller.abort();
    return pin();
  });
  const socket = await connect();
  const pending = link.transcribe(clip,controller.signal);
  socket.write(await ping(socket));
  await assert.rejects(pending,{name:'AbortError'});
  socket.resume();
  await until(()=>socket.destroyed);
  assert.equal(socket.bytesRead,17);
});

test('验签后及电脑收到音频后分别等待授权，公钥重新读取且相同，收到 G 才能返回结果',limit,async t=>{
  const {link,connect} = await fixture(t,()=>createPublicKey(computer.privateKey));
  const socket = await connect();
  const gates = [Promise.withResolvers<void>(),Promise.withResolvers<void>()];
  let calls = 0;
  const pending = link.transcribe({...clip,verify:()=>gates[calls++].promise},signal());
  const ack = await ping(socket);
  assert.equal(calls,0);
  socket.write(ack);
  await until(()=>calls===1);
  assert.equal(socket.bytesRead,17);
  gates[0].resolve();
  const header = await read(socket,22);
  assert.equal(header[0],0x56);
  assert.deepEqual(await read(socket,clip.audio.length),clip.audio);
  assert.equal(calls,1);
  const before = socket.bytesRead;
  socket.write(receipt(ack));
  await until(()=>calls===2);
  await assert.rejects(link.transcribe(clip,signal()),VoiceLinkBusy);
  assert.equal(socket.bytesRead,before);
  gates[1].resolve();
  const go = await read(socket,17);
  assert.equal(go[0],0x47);
  assert.deepEqual(go.subarray(1),ack.subarray(1,17));
  socket.write(result(ack.subarray(1,17),'本次授权'));
  assert.equal(await pending,'本次授权');
  assert.equal(calls,2);
});

test('任一次授权被拒均原样传播异常，永久禁止当前任务继续，迟到的通过不能撤销取消',limit,async t=>{
  const {link,connect} = await fixture(t);
  for (const stage of [1,2]) for (const action of ['deny','cancel','offline']) {
    const socket = await connect();
    const gate = Promise.withResolvers<void>();
    const client = new AbortController();
    let calls = 0;
    const pending = link.transcribe({...clip,verify:async()=>{
      if (++calls===stage) await gate.promise;
    }},client.signal);
    const ack = await ping(socket);
    if (stage===1) socket.write(ack);
    else {
      await audio(socket,ack,clip.audio,1,false);
      socket.write(receipt(ack));
    }
    await until(()=>calls===stage);
    const before = stage===1 ? 17 : 17+22+clip.audio.length;
    const denied = Error('synthetic authorization failure');
    if (action==='deny') {
      gate.reject(denied);
      await assert.rejects(pending,e=>e===denied);
    } else if (action==='cancel') {
      client.abort();
      await assert.rejects(pending,{name:'AbortError'});
    } else {
      socket.destroy();
      await assert.rejects(pending,VoiceLinkUnavailable);
    }
    gate.resolve();
    socket.resume();
    await until(()=>socket.destroyed);
    assert.equal(link.available(),false);
    assert.equal(socket.bytesRead,before);
  }
});

test('迟到的收齐通知、错序或错误编号、提前返回结果以及公钥失效都得不到 G',limit,async t=>{
  const next = generateKeyPairSync('ed25519');
  let selected:()=>KeyObject|undefined = pin;
  const {link,connect} = await fixture(t,()=>selected());
  for (const action of ['cancel','wrong','early','extra','rotate','missing','throws','during']) {
    selected = pin;
    const socket = await connect();
    const client = new AbortController();
    let calls = 0;
    const bytes = action==='cancel' ? Buffer.alloc(8*1024*1024,55) : clip.audio;
    const pending = link.transcribe({...clip,audio:bytes,verify:async()=>{
      if (++calls===2 && action==='during') selected = () => next.publicKey;
    }},client.signal);
    const ack = await ping(socket);
    await audio(socket,ack,bytes,1,false);
    const before = socket.bytesRead;
    if (action==='rotate') selected = () => next.publicKey;
    if (action==='missing') selected = () => undefined;
    if (action==='throws') selected = () => {throw Error('pin unavailable');};
    const ready = receipt(ack);
    if (action==='wrong') ready[6]^=1;
    const text = result(ack.subarray(1,17),'提前交付');
    socket.write(action==='extra' ? Buffer.concat([ready,text]) : action==='early' ? text : ready);
    if (action==='cancel') {
      client.abort();
      await assert.rejects(pending,{name:'AbortError'});
    } else await assert.rejects(pending,VoiceLinkUnavailable);
    socket.resume();
    await until(()=>socket.destroyed);
    assert.equal(link.available(),false);
    assert.equal(socket.bytesRead,before);
  }
});

test('本机桥仍在传输时取消，即使电脑稍后才读取积压数据也不会收到启动许可',limit,async t=>{
  const {link,connect} = await fixture(t);
  const socket = await connect();
  const client = new AbortController();
  const bytes = Buffer.alloc(8*1024*1024,55);
  let checks = 0;
  const pending = link.transcribe({...clip,audio:bytes,verify:async()=>{ checks++; }},client.signal);
  const ack = await ping(socket);
  socket.write(ack);
  assert.equal((await read(socket,22))[0],0x56);
  await wait(5);
  assert.ok(socket.bytesRead < bytes.length);
  client.abort();
  await assert.rejects(pending,{name:'AbortError'});
  socket.resume();
  await until(()=>socket.destroyed);
  assert.equal(checks,1);
  assert.ok(socket.bytesRead <= 17+22+bytes.length);
  assert.equal(link.available(),false);
});

test('空闲连接仅探活，长时间无回音则关闭，允许重新连接',limit,async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const {link,connect}=await fixture(t);
  const peer=await connect();
  t.mock.timers.tick(45000);
  assert.deepEqual(await read(peer,1),Buffer.of(0x48));
  peer.write(Buffer.of(0x49));
  await wait(20);
  t.mock.timers.tick(45000);
  assert.deepEqual(await read(peer,1),Buffer.of(0x48));
  t.mock.timers.tick(10001);
  assert.equal(link.available(),false);
  await wait(20);
  await connect();
  assert.equal(link.available(),true);
});
