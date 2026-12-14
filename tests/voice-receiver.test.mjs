import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { receiveVoice } from '../infra/voice/receiver.mjs';

const maxAudio = 8 * 1024 * 1024;
const nonce = number=>Buffer.alloc(16,number);
const ping = id=>Buffer.concat([Buffer.from([0x50]),id]);
const sign = id=>Buffer.concat([id,id,id,id]);
const ack = (id,signature=sign(id))=>Buffer.concat([Buffer.from([0x41]),id,signature]);
const ready = id=>Buffer.concat([Buffer.of(0x52),id]);
const grant = id=>Buffer.concat([Buffer.of(0x47),id]);
function voice(id,mime,size) {
  const header=Buffer.alloc(22);
  header[0]=0x56;
  id.copy(header,1);
  header[17]=mime;
  header.writeUInt32BE(size,18);
  return header;
}
function verify(frame,id,text) {
  const bytes=Buffer.from(text??'','utf8');
  assert.equal(frame[0],text===undefined?0x45:0x54);
  assert.deepEqual(frame.subarray(1,17),id);
  assert.equal(frame.readUInt32BE(17),bytes.length);
  assert.deepEqual(frame.subarray(21),bytes);
}

class Wire extends Duplex {
  output=[];
  holdReady=false;
  holdResult=false;
  releaseReady;
  releaseResult;

  _read() {}
  _write(chunk,_encoding,callback) {
    this.output.push(Buffer.from(chunk));
    if(this.holdReady&&chunk[0]===0x52) this.releaseReady=callback;
    else if(this.holdResult&&(chunk[0]===0x54||chunk[0]===0x45)) this.releaseResult=callback;
    else callback();
    this.emit('frame');
  }
  async next() {
    if(!this.output.length) await once(this,'frame',{signal:AbortSignal.timeout(2000)});
    return this.output.shift();
  }
}

async function fixture(t,recognize,signal,signAck=sign) {
  const wire=new Wire();
  const done=receiveVoice(wire,recognize,signal,signAck);
  t.after(()=>wire.destroy());
  assert.equal((await wire.next()).toString('ascii'),'NFVOICE3\n');
  return {wire,done};
}

async function audio(wire,id,mime,data) {
  wire.push(ping(id));
  assert.deepEqual(await wire.next(),ack(id));
  wire.push(Buffer.concat([voice(id,mime,data.length),data]));
  assert.deepEqual(await wire.next(),ready(id));
}

async function request(wire,id,mime,data) {
  await audio(wire,id,mime,data);
  wire.push(grant(id));
}

const flush = ()=>new Promise(resolve=>setImmediate(resolve));

test('只签完整、合规的 PING，签名器不能改动连接保存的 nonce',async t=>{
  const id=nonce(23), signature=Buffer.alloc(64,9);
  let signing=0;
  const {wire}=await fixture(t,()=> '完成',undefined,challenge=>{
    signing++;
    assert.deepEqual(challenge,id);
    assert.equal(challenge.buffer.byteLength,16);
    challenge.fill(4);
    return signature;
  });
  const opening=ping(id);
  wire.push(opening.subarray(0,16));
  await flush();
  assert.equal(signing,0);
  wire.push(opening.subarray(16));
  assert.deepEqual(await wire.next(),ack(id,signature));
  assert.equal(signing,1);
  wire.push(Buffer.concat([voice(id,1,1),Buffer.of(7)]));
  assert.deepEqual(await wire.next(),ready(id));
  wire.push(grant(id));
  verify(await wire.next(),id,'完成');
});

test('缺签名器、非 PING 和签名器返回无效内容时静默关连接',async t=>{
  await t.test('缺签名器不接受握手',async inner=>{
    const wire=new Wire();
    inner.after(()=>wire.destroy());
    await receiveVoice(wire,()=>undefined);
    assert.equal(wire.destroyed,true);
    assert.equal(wire.output.length,0);
  });
  await t.test('非 PING 不触发签名',async inner=>{
    let signing=0;
    const {wire,done}=await fixture(inner,()=>undefined,undefined,()=>{
      signing++;
      return Buffer.alloc(64);
    });
    wire.push(Buffer.concat([Buffer.of(0x51),nonce(1)]));
    await done;
    assert.equal(signing,0);
    assert.equal(wire.output.length,0);
  });
  for(const [label,signAck] of [
    ['抛出',()=>{throw Error('合成签名失败');}],
    ['短签名',()=>Buffer.alloc(63)],
    ['长签名',()=>Buffer.alloc(65)],
    ['非 Buffer',()=>new Uint8Array(64)],
    ['异步签名',async()=>{throw Error('合成异步签名失败');}],
  ]) await t.test(label,async inner=>{
    const {wire,done}=await fixture(inner,()=>undefined,undefined,signAck);
    wire.push(ping(nonce(1)));
    await done;
    assert.equal(wire.destroyed,true);
    assert.equal(wire.output.length,0);
  });
});

test('拼齐分包、允许合法头和正文同包，多笔串行且映射三种 MIME',async t=>{
  const captured=[];
  const {wire,done}=await fixture(t,async({audio,mime},signal)=>{
    assert.equal(signal.aborted,false);
    captured.push({reference:audio,audio:Buffer.from(audio),mime});
    return '合成文本';
  });
  const data=Buffer.from([1,2,3,4,5,6]);
  for(const type of [1,2,3]){
    const id=nonce(type), opening=ping(id), header=voice(id,type,data.length);
    wire.push(opening.subarray(0,1));
    assert.equal(wire.output.length,0);
    wire.push(opening.subarray(1,8));
    wire.push(opening.subarray(8));
    assert.deepEqual(await wire.next(),ack(id));
    wire.push(header.subarray(0,11));
    wire.push(Buffer.concat([header.subarray(11),data.subarray(0,2)]));
    wire.push(data.subarray(2));
    assert.deepEqual(await wire.next(),ready(id));
    wire.push(grant(id).subarray(0,5));
    wire.push(grant(id).subarray(5));
    verify(await wire.next(),id,'合成文本');
    assert.deepEqual(captured.at(-1).reference,Buffer.alloc(data.length));
  }
  assert.deepEqual(captured.map(row=>row.mime),['audio/webm','audio/mp4','audio/ogg']);
  assert.deepEqual(captured.map(row=>row.audio),[data,data,data]);
  wire.destroy();
  await done;
  assert.equal(wire.listenerCount('data'),0);
});

test('异常或越界识别只回固定失败帧，同连接仍可按新编号继续',async t=>{
  const invalid=[new Error('合成隐私错误'),'', ' '.repeat(8),'a'.repeat(4001),'\uD800','\x00隐藏控制符'];
  const valid='合'.repeat(4000);
  let index=0;
  const {wire}=await fixture(t,()=>{
    const result=index<invalid.length?invalid[index]:valid;
    index++;
    if(result instanceof Error)throw result;
    return result;
  });
  for(let item=0;item<=invalid.length;item++){
    const id=nonce(item+1);
    await request(wire,id,1,Buffer.of(1));
    verify(await wire.next(),id,item===invalid.length?valid:undefined);
  }
});

test('恰好 8 MiB 可分片接收，超过声明上限时提前终止',async t=>{
  let received=0;
  const {wire,done}=await fixture(t,async({audio})=>{
    received=audio.length;
    assert.equal(audio[0],93);
    assert.equal(audio.at(-1),93);
    return '上限';
  });
  const first=nonce(1);
  wire.push(ping(first));
  assert.deepEqual(await wire.next(),ack(first));
  wire.push(voice(first,2,maxAudio));
  const piece=Buffer.alloc(maxAudio/8,93);
  for(let i=0;i<8;i++) wire.push(piece);
  assert.deepEqual(await wire.next(),ready(first));
  wire.push(grant(first));
  verify(await wire.next(),first,'上限');
  assert.equal(received,maxAudio);
  const second=nonce(2);
  wire.push(ping(second));
  assert.deepEqual(await wire.next(),ack(second));
  wire.push(voice(second,2,maxAudio+1));
  await done;
  assert.equal(wire.destroyed,true);
  assert.equal(wire.output.length,0);
});

test('拒绝错误 opcode、引用 nonce、MIME 和无效长度',async t=>{
  for(const [name,header] of [
    ['错误类型',()=>Buffer.concat([Buffer.of(0x55),voice(nonce(1),1,2).subarray(1)])],
    ['错 nonce',()=>voice(nonce(2),1,2)],
    ['错 MIME',()=>voice(nonce(1),4,2)],
    ['零长度',()=>voice(nonce(1),1,0)],
    ['极端长度',()=>voice(nonce(1),1,0xffffffff)],
  ]) await t.test(name,async inner=>{
    let calls=0;
    const {wire,done}=await fixture(inner,()=>{calls++;});
    wire.push(ping(nonce(1)));
    assert.deepEqual(await wire.next(),ack(nonce(1)));
    wire.push(header());
    await done;
    assert.equal(calls,0);
    assert.equal(wire.output.length,0);
  });
});

test('抢发的粘包没有副作用，不能重放已确认的 nonce',async t=>{
  for(const kind of ['过早发送头','在音频后抢发下一条','重放 nonce']) await t.test(kind,async inner=>{
    let calls=0, signed=0;
    const {wire,done}=await fixture(inner,()=>{calls++;return '完成';},undefined,id=>{
      signed++;
      return sign(id);
    });
    const id=nonce(1);
    if(kind==='过早发送头'){
      wire.push(Buffer.concat([ping(id),voice(id,1,1),Buffer.of(7)]));
    }else if(kind==='在音频后抢发下一条'){
      wire.push(ping(id));
      assert.deepEqual(await wire.next(),ack(id));
      wire.push(Buffer.concat([voice(id,1,1),Buffer.of(7),ping(nonce(2))]));
    }else{
      await request(wire,id,1,Buffer.of(7));
      verify(await wire.next(),id,'完成');
      wire.push(ping(id));
    }
    await done;
    assert.equal(calls,kind==='重放 nonce'?1:0);
    assert.equal(signed,kind==='过早发送头'?0:1);
    assert.equal(wire.output.length,0);
  });
});

test('只有完整同号 G 才识别，取消、抢发、损坏或 R 写阻塞都会清理',async t=>{
  for(const stage of ['R 后无 G 断开','R 后无 G 撤销','紧跟音频抢发 G','R 未写出就抢发 G','G 错 nonce','G 后夹带下一条']) {
    await t.test(stage,async inner=>{
      const outer=new AbortController();
      let recognized=0;
      const {wire,done}=await fixture(inner,()=>{recognized++;},outer.signal);
      const id=nonce(1);
      const source=Buffer.alloc(257,7);
      let buffered;
      if(stage==='R 后无 G 撤销'){
        const allocate=Buffer.alloc;
        inner.mock.method(Buffer,'alloc',(size,...args)=>{
          const bytes=allocate(size,...args);
          if(size===source.length) buffered=bytes;
          return bytes;
        });
      }
      if(stage==='紧跟音频抢发 G'){
        wire.push(ping(id));
        assert.deepEqual(await wire.next(),ack(id));
        wire.push(Buffer.concat([voice(id,1,1),Buffer.of(7),grant(id)]));
      }else{
        wire.holdReady=stage==='R 未写出就抢发 G';
        await audio(wire,id,1,source);
        assert.equal(recognized,0);
        if(stage==='R 后无 G 撤销') assert.deepEqual(buffered,source);
        if(stage==='R 后无 G 断开') wire.push(null);
        if(stage==='R 后无 G 撤销') outer.abort();
        if(stage==='R 未写出就抢发 G') wire.push(grant(id));
        if(stage==='G 错 nonce') wire.push(grant(nonce(2)));
        if(stage==='G 后夹带下一条') wire.push(Buffer.concat([grant(id),ping(nonce(2))]));
      }
      await done;
      wire.releaseReady?.();
      await flush();
      assert.equal(recognized,0);
      if(stage==='R 后无 G 撤销') assert.ok(buffered.every(byte=>byte===0));
      assert.equal(wire.output.length,0);
      assert.equal(wire.destroyed,true);
    });
  }
});

test('重放记录用满会关闭连接，旧编号不会被逐出后重新接受',async t=>{
  const {wire,done}=await fixture(t,()=>undefined);
  const id=Buffer.alloc(16);
  for(let index=0;index<4096;index++){
    id.writeUInt32BE(index,12);
    await request(wire,id,1,Buffer.of(7));
    verify(await wire.next(),id);
  }
  id.writeUInt32BE(4096,12);
  wire.push(ping(id));
  await done;
  assert.equal(wire.destroyed,true);
  assert.equal(wire.output.length,0);
});

test('断开、外部撤销或识别中抢发，均同步撤销并清零本件缓冲',async t=>{
  for(const kind of ['远端读完关闭','流异常断开','外部信号撤销','识别时抢发']) await t.test(kind,async inner=>{
    const external=new AbortController(), entered=Promise.withResolvers(), late=Promise.withResolvers();
    const {wire,done}=await fixture(inner,(input,signal)=>{
      entered.resolve({input,signal});
      return late.promise;
    },external.signal);
    await request(wire,nonce(1),1,Buffer.of(2,4,6));
    const {input,signal}=await entered.promise;
    assert.deepEqual(input.audio,Buffer.of(2,4,6));
    if(kind==='远端读完关闭') wire.push(null);
    if(kind==='流异常断开') wire.destroy(Error('合成私密错误'));
    if(kind==='外部信号撤销') external.abort(Error('合成撤销原因'));
    if(kind==='识别时抢发') wire.push(ping(nonce(2)));
    await done;
    assert.equal(signal.aborted,true);
    assert.equal(signal.reason.name,'AbortError');
    assert.deepEqual(input.audio,Buffer.alloc(3));
    late.reject(Error('合成的迟到错误'));
    await flush();
    assert.equal(wire.output.length,0);
    assert.equal(wire.destroyed,true);
  });
});

test('部分 ping、部分音频、等 G、识别及不可写出的结果共用 12 秒期限',async t=>{
  for(const stage of ['部分 ping','缺音频','缺 G','识别中','结果写阻塞']) await t.test(stage,async inner=>{
    inner.mock.timers.enable({apis:['setTimeout']});
    const started=Promise.withResolvers(), late=Promise.withResolvers();
    const {wire,done}=await fixture(inner,(input,signal)=>{
      started.resolve({input,signal});
      return stage==='结果写阻塞'?'完成':late.promise;
    });
    let active, elapsed=0;
    if(stage==='部分 ping'){
      wire.push(Buffer.of(0x50));
      await flush();
    }else if(stage==='缺音频'){
      const id=nonce(1);
      wire.push(ping(id));
      assert.deepEqual(await wire.next(),ack(id));
      wire.push(Buffer.concat([voice(id,1,2),Buffer.of(9)]));
      await flush();
    }else if(stage==='缺 G'){
      const id=nonce(1);
      wire.push(ping(id));
      assert.deepEqual(await wire.next(),ack(id));
      elapsed=6000;
      inner.mock.timers.tick(elapsed);
      wire.push(Buffer.concat([voice(id,1,1),Buffer.of(7)]));
      assert.deepEqual(await wire.next(),ready(id));
    }else{
      wire.holdResult=stage==='结果写阻塞';
      await request(wire,nonce(1),1,Buffer.of(7));
      active=await started.promise;
      if(wire.holdResult)verify(await wire.next(),nonce(1),'完成');
    }
    inner.mock.timers.tick(11999-elapsed);
    assert.equal(wire.destroyed,false);
    inner.mock.timers.tick(1);
    await done;
    assert.equal(wire.destroyed,true);
    if(stage==='识别中'){
      assert.equal(active.signal.aborted,true);
      assert.deepEqual(active.input.audio,Buffer.of(0));
      late.resolve('超时后的文本');
      await flush();
    }
    wire.releaseResult?.();
    assert.equal(wire.output.length,0);
  });
});

test('探活不触发识别，允许探活和下一次挑战合包',async t=>{
  let calls=0;
  const {wire}=await fixture(t,async()=>{calls++;return '合成';});
  const id=nonce(9);
  wire.push(Buffer.concat([Buffer.of(0x48),ping(id)]));
  assert.deepEqual(await wire.next(),Buffer.of(0x49));
  assert.deepEqual(await wire.next(),ack(id));
  assert.equal(calls,0);
});
