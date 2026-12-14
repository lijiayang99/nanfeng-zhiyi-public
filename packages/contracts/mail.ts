import {validDate,type Anniversary} from './anniversary.ts';

export const LETTER_LIMIT=2000, MAIL_LIMIT=256, MAIL_ATTEMPTS=2048;
export type SendLetter={requestId:string; text:string; schedule:string|null};
export type Letter={id:string;serial?:number; status:'pending'|'sent'|'received'; deliverAt:number};
export type Mailbox={items:Letter[]; available:number; now:number};
export type Reminder={anniversary:Anniversary; revision:number; enabled:boolean; due:string|null};
export type ReminderAction={action:'enable'|'disable'|'seen'; revision:number; anniversaryRevision:number; date?:string};
export function beijingTime(ms:number){
  return new Date(ms+8*3600000).toISOString().slice(0,16);
}
export function scheduledTime(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d$/.test(value)||!validDate(value.slice(0,10))) return NaN;
  return Date.parse(value+':00+08:00');
}
export const mailId=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export const letterText=(v:unknown):v is string=>typeof v==='string'&&v.length<=LETTER_LIMIT&&!!v.trim()&&v===v.trim()&&!/[\ud800-\udfff\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(v);
export function sendLetter(value:unknown):value is SendLetter{
  if(!value||typeof value!=='object'||Object.keys(value).length!==3) return false;
  const {requestId,text,schedule}=value as SendLetter;
  return mailId(requestId)&&letterText(text)&&(schedule===null||Number.isFinite(scheduledTime(schedule)));
}
export function reminderAction(value:unknown):value is ReminderAction{
  if(!value||typeof value!=='object')return false;
  const {revision,anniversaryRevision,action,date}=value as ReminderAction;
  return [revision,anniversaryRevision].every(n=>Number.isSafeInteger(n)&&n>=0) &&
    (action==='seen'?Object.keys(value).length===4&&validDate(date):
      Object.keys(value).length===3&&(action==='enable'||action==='disable'));
}

// A response can only close the draft that supplied this private key.
export type MailReceipt={requestId:string}&(Letter|{status:'missing'|'cancelled'});
export function validReceipt(result:MailReceipt,letter:SendLetter,checking:boolean){
  if(result?.requestId!==letter.requestId)return false;
  if(!('id' in result))return checking&&(result.status==='missing'||result.status==='cancelled');
  if(!mailId(result.id)||result.id===result.requestId||!Number.isSafeInteger(result.deliverAt)||result.deliverAt<=0)
    return false;
  if(result.status==='pending'&&(!Number.isInteger(result.serial)||result.serial!<1||result.serial!>MAIL_ATTEMPTS))return false;
  if(letter.schedule===null)return result.status==='sent';
  return (result.status==='pending'||result.status==='sent')&&result.deliverAt===scheduledTime(letter.schedule);
}
