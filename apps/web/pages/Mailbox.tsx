import {useLayoutEffect,useRef,useState,type RefObject} from 'react';
import {beijingTime,LETTER_LIMIT,MAIL_LIMIT,MAIL_ATTEMPTS,sendLetter,validReceipt,type MailReceipt,type Mailbox,type Letter,type Reminder,type SendLetter} from '../../../packages/contracts/mail.ts';
import {ApiError,request} from '../api.ts';
import {Icon} from '../art.tsx';
import { Postmark } from './Postmark.tsx';
import './mail.css';

const path='me/mail';
const stamp=(ms:number)=>beijingTime(ms).replace('T',' ');
type Access={online:boolean;expired():void};
type Guard=RefObject<(()=>boolean)|null>;

// Scheduled delivery is determined on the server. No recipient timer, cursor
// or push can disclose whether another member has queued a future letter.
function useRead<T>(url:string,revision:string,online:boolean,expired:()=>void,interval:number){
  const [data,setData]=useState<T>();
  const [failed,setFailed]=useState(false);
  const [retry,setRetry]=useState(0);
  useLayoutEffect(()=>{
    setData(undefined);
    setFailed(false);
    if(!online)return;
    let timer:number|undefined,active:AbortController|undefined;
    function refresh(){
      window.clearTimeout(timer);
      active?.abort();
      if(document.hidden)return;
      const controller=active=new AbortController();
      void request<T>(url,{signal:controller.signal}).then(result=>{
        if(controller.signal.aborted)return;
        setFailed(false);
        setData(result);
      }).catch(error=>{
        if(controller.signal.aborted)return;
        if(error instanceof ApiError&&error.status===401)return expired();
        setData(undefined);
        setFailed(true);
      }).finally(()=>{
        if(interval&&!controller.signal.aborted)timer=window.setTimeout(refresh,interval);
      });
    }
    refresh();
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{
      active?.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus',refresh);
      document.removeEventListener('visibilitychange',refresh);
    };
  },[url,revision,online,expired,interval,retry]);
  return {data,failed,reload:()=>setRetry(n=>n+1)};
}
export function useMailReminder(online:boolean,expired:()=>void,revision:string){
  return useRead<Reminder>(path+'/reminder',revision,online,expired,60000);
}
type Props=Access & {
  revision:number; peer:string; intercept:Guard; reminder:ReturnType<typeof useMailReminder>;
};
function useBack(intercept:Guard,back:()=>void){
  useLayoutEffect(()=>{
    intercept.current=()=>{back();return true;};
    return ()=>{intercept.current=null;};
  },[intercept,back]);
}
function ReadLetter({item,peer,online,expired,intercept,close}:Props & {item:Letter;close():void}){
  const {data,failed,reload}=useRead<{text:string}>(path+'/'+item.id,'',online,expired,0);
  useBack(intercept,close);
  return <article className="mail-paper" data-keep-open="true">
    <small>{item.status==='received'?'来自 '+peer:'写给 '+peer} · 北京时间 {stamp(item.deliverAt)}</small>
    {data?<p>{data.text}</p>:failed?<button className="option" onClick={reload}>重新读信</button>:
      <p>{online?'正在拆信…':'重新连接后才能读信。'}</p>}
    <button className="option" onClick={close}>回到信箱</button>
  </article>;
}
function Compose({online,expired,peer,intercept,close}:Props & {close(serial?:number):void}){
  const [text,setText]=useState('');
  const [timed,setTimed]=useState(false);
  const [schedule,setSchedule]=useState('');
  const [preview,setPreview]=useState<SendLetter>();
  const [discard,setDiscard]=useState(false);
  const [unknown,setUnknown]=useState(false);
  const [retry,setRetry]=useState(false);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const lock=useRef<AbortController>(null);
  useLayoutEffect(()=>()=>lock.current?.abort(),[]);
  function back(){
    if (busy)return;
    if(discard)setDiscard(false);
    else if(preview&&!unknown&&!retry)setPreview(undefined);
    else if(text)setDiscard(true);
    else close();
  }
  useBack(intercept,back);
  function check(){
    const value={text:text.trim(),schedule:timed?schedule:null,requestId:crypto.randomUUID()};
    if(!sendLetter(value))return setIssue('请检查正文和投递时间。');
    setIssue('');
    setPreview(value);
  }
  async function submit(letter:SendLetter){
    if(!online||lock.current)return;
    const control=lock.current=new AbortController();
    setBusy(true);
    setIssue('');
    try{
      const result=await request<MailReceipt>(unknown?path+'/receipt':path,{
        signal:control.signal,method:unknown?'POST':'PUT',
        body:JSON.stringify(unknown?{requestId:letter.requestId}:letter),
      });
      if(control.signal.aborted)return;
      if(!validReceipt(result,letter,unknown))throw Error();
      if(unknown&&result.status==='missing'){
        setUnknown(false);setRetry(true);
        return setIssue('尚未查到回执。可用同一编号再次确认，不会重复寄出。');
      }
      close(result.status==='pending'?result.serial:undefined);
    }catch(error){
      if(control.signal.aborted)return;
      if(error instanceof ApiError&&error.status===401)return expired();
      if(!unknown&&error instanceof ApiError&&[400,409].includes(error.status)){
        setPreview(undefined);setRetry(false);
        setIssue('没有新增信件。请核对北京时间、信箱余量和已寄出的信。');
      }else{
        setUnknown(true);
        setIssue('投递结果尚未核实。先核对回执，不会自动重寄。');
      }
    }finally{
      lock.current=null;
      if(!control.signal.aborted)setBusy(false);
    }
  }
  return <div className="mail-paper" data-keep-open="true">
    <h2>写给 {peer}</h2>
    <p className="hint">共用密码可切换身份。定时信投递前双方都不能读回正文，到点后两人可读。信件不进聊天或小灯。</p>
    {issue&&<p role="alert">{issue}</p>}
    {discard?<div>
      <p>{unknown||retry?'离开不会取消已经提交的信，回信箱核对后再写。':'放弃后，未寄出的内容无法找回。'}</p>
      <button className="primary" onClick={()=>setDiscard(false)}>继续写信</button>
      <button className="option" onClick={()=>close()}>{unknown||retry?'离开并核对信箱':'放弃草稿'}</button>
    </div>:preview?<div>
      <p>{preview.text}</p>
      <strong>{preview.schedule?'北京时间 '+preview.schedule.replace('T',' ')+' 投递':'确认后立即投递，无法取消'}</strong>
      <button className="primary" disabled={!online||busy} onClick={()=>void submit(preview)}>{busy?'正在核对…':unknown?'核对投递回执':retry?'同一编号重试':timed?'确认定时投递':'确认立即投递'}</button>
      <button className="option" disabled={busy} onClick={back}>{unknown||retry?'离开写信页':'继续编辑'}</button>
    </div>:<>
      <label>信件正文<textarea rows={7} autoComplete="off" aria-invalid={text.trim().length>LETTER_LIMIT} value={text} onChange={e=>setText(e.target.value)}/></label>
      <small>{text.trim().length} / {LETTER_LIMIT} · 草稿只在本页保留</small>
      {text.trim().length>LETTER_LIMIT&&<p role="alert">内容已完整保留。请缩短后再核对。</p>}
      <label><input type="checkbox" checked={timed} onChange={e=>setTimed(e.target.checked)}/> 定时投递</label>
      {timed&&<label>投递时间（北京时间）<input type="datetime-local" value={schedule} onChange={e=>setSchedule(e.target.value)}/></label>}
      <button className="primary" disabled={!text.trim()||text.trim().length>LETTER_LIMIT||timed&&!schedule} onClick={check}>核对信件</button>
      <button className="option" onClick={back}>返回信箱</button>
    </>}
    {!online&&<p>离线中，可以继续写。重新连接后请亲自确认。</p>}
  </div>;
}

const folders = [
  ['all','全部'], ['received','收到'], ['sent','寄出'], ['pending','定时'],
] as const;
type Folder = typeof folders[number][0];
const pageSize = 20;

export function Mail(props:Props){
  const {revision,peer,online,expired,reminder}=props;
  const box=useRead<Mailbox>(path,String(revision),online,expired,20000);
  const [view,setView]=useState<'write'|Letter>();
  const [folder,setFolder]=useState<Folder>('all');
  const [limit,setLimit]=useState(pageSize);
  const origin=useRef<string>(null);
  const home=useRef<HTMLDivElement>(null);
  const filtered=box.data?.items.filter(item=>folder==='all'||item.status===folder)??[];
  useLayoutEffect(()=>{
    if(view||!box.data||!origin.current||!home.current)return;
    const index=filtered.findIndex(item=>item.id===origin.current);
    if(index>=limit){setLimit(Math.ceil((index+1)/pageSize)*pageSize);return;}
    const entry=Array.from(home.current.querySelectorAll<HTMLButtonElement>('[data-letter]'))
      .find(el=>el.dataset.letter===origin.current);
    if(entry){
      entry.scrollIntoView({block:'center'});
      entry.focus({preventScroll:true});
    }
    origin.current=null;
  },[box.data,folder,limit,view,filtered]);
  const [cancel,setCancel]=useState<string>();
  const [issue,setIssue]=useState('');
  const [busy,setBusy]=useState(false);
  const lock=useRef<AbortController>(null);
  useLayoutEffect(()=>()=>lock.current?.abort(),[]);
  useLayoutEffect(()=>setCancel(undefined),[revision,online]);
  const [receipt,setReceipt]=useState<number>();
  function close(serial?:number){
    setReceipt(serial);
    if(view==='write'){setLimit(pageSize);setFolder('all');}
    else if(view)origin.current=view.id;
    setView(undefined);
    setIssue('');
    if(view==='write')box.reload();
  }
  async function update(id:string,action?:'enable'|'disable'|'seen'){
    if(!online||lock.current)return;
    const r=reminder.data;
    if(action&&!r)return;
    const control=lock.current=new AbortController();
    setBusy(true);
    setIssue('');
    setReceipt(undefined);
    try{
      await request(path+'/'+id,{signal:control.signal,method:action?'PUT':'DELETE',
        body:action&&r?JSON.stringify({action,revision:r.revision,anniversaryRevision:r.anniversary.revision,
          date:action==='seen'?r.due:undefined}):undefined});
    }catch(error){
      if(control.signal.aborted)return;
      if(error instanceof ApiError&&error.status===401)return expired();
      setIssue('操作结果未核实，请核对最新状态。到点的信无法取消。');
    }finally{
      lock.current=null;
      if(!control.signal.aborted){setBusy(false);setCancel(undefined);box.reload();reminder.reload();}
    }
  }
  if(view==='write')return <Compose {...props} close={close}/>;
  if(view)return <ReadLetter {...props} item={view} close={()=>close()}/>;
  const r=reminder.data;
  const reminderCard=(
    <section className="mail-paper">
      <h3>纪念日提醒</h3>
      <p className="hint">仅本人登录后在小窗内提醒，不需要系统通知权限，不发推送。改日期后需重新开启。</p>
      {r?r.anniversary.date?<>
        <small>每年 {r.anniversary.date.slice(5)} 零点起{r.anniversary.date.endsWith('02-29')?'（非闰年 02-28）':''}</small>
        {r.due&&<p>{r.due} 是我们的纪念日 <button className="option" disabled={busy} onClick={()=>void update('reminder','seen')}>知道了</button></p>}
        <button className="option" disabled={busy} onClick={()=>void update('reminder',r.enabled?'disable':'enable')}>{r.enabled?'关闭我的站内提醒':'开启我的站内提醒'}</button>
      </>:<small>在「我们」设置纪念日后即可开启。</small>:reminder.failed?
        <button className="option" onClick={reminder.reload}>重新核对提醒</button>:null}
    </section>
  );
  return <div ref={home} className="mail-home" data-keep-open={busy||!!cancel}>
    <header><Postmark/><h2>见字如面</h2><button className="primary" disabled={busy||!box.data?.available}
      onClick={()=>{setCancel(undefined);setView('write');}}>写信</button></header>
    {!online&&<p role="status">重新连接后会核对信件和提醒。</p>}
    {issue&&<p role="alert">{issue}</p>}
    {receipt&&<p role="status" className="mail-scheduled">已安排投递 · 信件编号 {receipt}</p>}
    {r?.due&&reminderCard}
    <div className="mail-ledger"><h3>往来信件</h3><small>北京时间</small></div>
    {box.data&&(box.data.items.length>5||folder!=='all')&&<div className="mail-folders" role="group" aria-label="信件分类">
      {folders.map(([key,label])=><button type="button" key={key} aria-pressed={folder===key} disabled={busy}
        onClick={()=>{setFolder(key);setLimit(pageSize);setCancel(undefined);}}>{label}</button>)}
    </div>}
    {box.failed?<button className="option" onClick={box.reload}>重新加载信箱</button>:
      box.data?filtered.length?filtered.slice(0,limit).map(item=><article className="mail-row" key={item.id}>
        {item.status==='pending'?<>
          <strong>等待投递 · {stamp(item.deliverAt)}<br/><small>信件编号 {item.serial}</small></strong>
          {cancel===item.id?<div>
            <p>取消后当前信箱清除正文，早先备份仍可能保留。</p>
            <button className="option" disabled={busy} onClick={()=>setCancel(undefined)}>保留定时信</button>
            <button className="option" disabled={busy} onClick={()=>void update(item.id)}>{busy?'正在取消…':'确认取消投递'}</button>
          </div>:<button className="option" disabled={busy} onClick={()=>setCancel(item.id)}>取消投递</button>}
        </>:<button className={`mail-link ${item.status}`} data-letter={item.id} onClick={()=>setView(item)}>
          <Icon name={item.status==="received"?"mail":"send"} size={18}/>{item.status==='received'?'来自 '+peer:'写给 '+peer}
          <small>{stamp(item.deliverAt)}</small><Icon name="right" size={15}/>
        </button>}
      </article>):<p className="mail-empty">{folder==='all'?'这里还没有信。想说的话，慢慢写。':'这一栏暂时没有信。'}</p>:online&&<p>正在核对信箱…</p>}
    {filtered.length>limit&&<button type="button" className="option mail-more" onClick={()=>setLimit(n=>n+pageSize)}>查看更多信件</button>}
    <details><summary>信箱容量{box.data&&' · 还能寄 '+box.data.available+' 封'}</summary>
      <p>每人最多保留 {MAIL_LIMIT} 封，含取消最多提交 {MAIL_ATTEMPTS} 次。</p>
    </details>
    {!r?.due&&reminderCard}
  </div>;
}
