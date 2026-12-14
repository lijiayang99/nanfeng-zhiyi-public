import {mailId,reminderAction,sendLetter} from '../../../packages/contracts/mail.ts';
import type {Hub} from '../realtime.ts';
import type {Store} from '../store.ts';
import {json,jsonBody,RequestError,type AuthenticatedRoute} from './shared.ts';

function checked<T>(value:T){
  if(typeof value==='string'){
    const status=value==='unauthorized'?401:value==='missing'?404:value==='invalid'?400:409;
    throw new RequestError(status,'mail_'+value);
  }
  return value as Exclude<T,string>;
}
export function createMailRoutes(store:Store,hub:Hub):AuthenticatedRoute{
  const root='/api/me/mail';
  return async({req,res,pathname,url,method,session,digest})=>{
    if(pathname!==root&&!pathname.startsWith(root+'/'))return;
    if(url.search)throw new RequestError(400,'mail_invalid');
    const notify=()=>hub.sendTo(session.id,{type:'mail'});
    if(pathname===root){
      if(method==='GET')return json(res,200,checked(await store.mailbox(digest)));
      if(method!=='PUT')return;
      const body=await jsonBody(req);
      if(!sendLetter(body))throw new RequestError(400,'mail_invalid');
      const {item,changed}=checked(await store.postLetter(digest,body));
      if(changed){
        if(item.status==='pending')notify();
        else hub.broadcast({type:'mail'});
      }
      return json(res,200,{requestId:body.requestId,...item});
    }
    if(pathname===root+'/receipt'&&method==='POST'){
      const body=await jsonBody(req);
      if(Object.keys(body).length!==1||!mailId(body.requestId))throw new RequestError(400,'mail_invalid');
      return json(res,200,{requestId:body.requestId,...checked(await store.mailReceipt(digest,body.requestId))});
    }
    if(pathname===root+'/reminder'){
      if(method==='GET')return json(res,200,checked(await store.mailReminder(digest)));
      if(method!=='PUT')return;
      const body=await jsonBody(req);
      if(!reminderAction(body))throw new RequestError(400,'mail_invalid');
      const value=checked(await store.mailReminder(digest,body));
      notify();
      return json(res,200,value);
    }
    const id=pathname.slice(root.length+1);
    if(!mailId(id))throw new RequestError(400,'mail_invalid');
    if(method==='GET')return json(res,200,checked(await store.openLetter(digest,id)));
    if(method==='DELETE'){
      const {changed}=checked(await store.cancelLetter(digest,id));
      if(changed)notify();
      return json(res,200,{cancelled:true});
    }
  };
}
