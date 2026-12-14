import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openStore,tokenDigest} from '../apps/server/store.ts';
import {openCode, type LampInput} from '../apps/server/lamp.ts';
import {relayConfig} from '../apps/server/ice.ts';

test('小灯只学本人允许的语气，按相关性使用明确选中的回忆，本人发言仍值班，点关灯才取消在途生成', async t=>{
  const captures:LampInput[]=[];
  let resume: (text:string)=>void = ()=>{};
  let start:()=>void=()=>{};
  const pending=new Promise<void>(resolve=>{start=resolve;});
  const store=await openStore(undefined,Date.now,async input=>{
    captures.push(input);
    if(input.text==='稍等') { start();return new Promise<string>(resolve=>{resume=resolve;}); }
    if(input.text==='超时') throw new Error('timeout');
    return '一起看晚霞呀';
  });
  t.after(()=>store.close());
  const [a,b]=await store.seedDemo();
  const cookie=async (x:typeof a)=>tokenDigest((await store.signIn(x.login,x.password))!.token);
  const alice=await cookie(a),bob=await cookie(b);
  async function say(digest:string,text:string,privateMessage=false){
    const value=await store.write(digest,randomUUID(),{text,attachmentId:null,replyPolicy:privateMessage?'human-only':'allow-ai'});
    assert.ok('kind' in value);
    return value.job;
  }
  await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname:'甜甜',learning:true});
  await say(bob,'宝宝，晚安呀');
  await say(bob,'宝宝，早呀');
  await say(bob,'只给你的文字',true);
  const voice=await store.duty('b');
  assert.equal(voice.count,2);
  assert.match(voice.style,/宝宝/);
  assert.equal((await store.duty('a')).count,0);
  assert.equal((await store.duty('a')).profile.nickname,'');
  for (const [title,shareAI] of [['湖边晚霞',true],['湖边秘密',false],['冬日雪人',true]] as const){
    await store.changeMoment(bob,{kind:'memory',date:'2025-01-01',title,body:'',shareAI});
  }
  await store.changeDuty(bob,{mode:'always',note:'备用留言'});
  assert.equal(await say(alice,'只让本人看到',true),undefined);
  const job=await say(alice,'湖边散步');
  assert.equal((await store.publishReply(job!))?.body,'一起看晚霞呀');
  assert.equal(captures[0].nickname,'甜甜');
  assert.equal(captures[0].memories.length,1);
  assert.match(captures[0].memories[0],/晚霞/);
  assert.doesNotMatch(JSON.stringify(captures),/秘密|雪人|早呀|本人看到|只给你/);
  assert.equal((await store.publishReply((await say(alice,'超时'))!))?.body,'备用留言');
  const late=store.publishReply((await say(alice,'稍等'))!);
  await pending;
  await say(bob,'我回来啦');
  assert.equal((await store.duty('b')).me.active,true);
  await store.changeDuty(bob,{mode:'off'});
  resume('迟到的回答');
  assert.equal(await late,null);
  await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname:'',learning:false});
  assert.equal((await store.duty('b')).count,0);
  assert.equal((await store.duty('b')).style,'');
});
test('模型仅走固定 Go API，拒绝不安全的返回，TURN 每次生成独立凭据',async()=>{
  const call=openCode('fake',async (url,options)=>{
    assert.equal(url,'https://opencode.ai/inference/go/v1/chat/completions');
    assert.equal(options?.redirect,'error');
    return Response.json({choices:[{message:{content:'我保证明天一定来'}}]});
  });
  assert.equal(await call({text:'测试',style:'',nickname:'',memories:[]},new AbortController().signal),null);
  const a=relayConfig('test','127.0.0.1'),b=relayConfig('test','127.0.0.1');
  assert.notEqual(a[1].credential,b[1].credential);
  assert.equal(a[1].urls.length,2);
});
