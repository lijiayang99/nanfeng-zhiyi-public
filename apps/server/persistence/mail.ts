import type {PGlite,Transaction} from '@electric-sql/pglite';
import {validDate,type Anniversary} from '../../../packages/contracts/anniversary.ts';
import {beijingTime,letterText,mailId,MAIL_LIMIT,MAIL_ATTEMPTS,sendLetter,scheduledTime,reminderAction,
  type Letter,type Mailbox,type Reminder,type ReminderAction,type SendLetter} from '../../../packages/contracts/mail.ts';
import {lockSession} from './accounts.ts';
import {lockRoom} from './room.ts';

// Both columns are also exported by older versions. Never return a participant
// row to a browser. The private request ID is echoed only to its submitter.
export const mailSchema=`
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS mailbox jsonb;
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS mail_reminder jsonb;`;

type Saved={id:string;requestId:string;createdAt:number;deliverAt:number;text:string|null};
type Preference={revision:number;anniversaryRevision:number;from:string|null;seen:string|null};
type Member='a'|'b';
export function validMailbox(value:unknown,ids:Set<string>){
  if(!Array.isArray(value)||!value.length||value.length>MAIL_ATTEMPTS)return false;
  const requests=new Set<string>();
  let active=0;
  return value.every(row=>{
    if(!row||typeof row!=='object'||Object.keys(row).length!==5)return false;
    const {id,requestId,createdAt,deliverAt,text}=row;
    if(!mailId(id)||id===requestId||ids.has(id)||!mailId(requestId)||requests.has(requestId))return false;
    ids.add(id);requests.add(requestId);
    return [createdAt,deliverAt].every(n=>Number.isSafeInteger(n)&&n>=0&&n<Date.UTC(2200,0,1))&&
      (deliverAt===createdAt||deliverAt>createdAt&&deliverAt%60000===0)&&
      (text===null?deliverAt>createdAt:letterText(text)&&++active<=MAIL_LIMIT);
  });
}
export function validMailReminder(value:unknown){
  if(!value||typeof value!=='object'||Object.keys(value).length!==4)return false;
  const {from,seen,revision,anniversaryRevision}=value as Preference;
  return Number.isSafeInteger(revision)&&revision>0&&Number.isSafeInteger(anniversaryRevision)&&anniversaryRevision>=0&&
    (from===null?seen===null:validDate(from)&&(seen===null||validDate(seen)&&seen>=from));
}
function reminder(anniversary:Anniversary,p:Preference|null,today:string):Reminder {
  const enabled=!!anniversary.date&&!!p?.from&&p.anniversaryRevision===anniversary.revision;
  let due=null;
  if(enabled&&p.from&&anniversary.date){
    const day=(year:number)=>{
      const date=year+anniversary.date!.slice(4);
      return validDate(date)?date:year+'-02-28';
    };
    const year=Number(today.slice(0,4));
    const latest=day(year)>today?day(year-1):day(year);
    if(latest>=anniversary.date&&latest>=p.from&&(!p.seen||p.seen<latest)) due=latest;
  }
  return {anniversary,enabled,due,revision:p?.revision??0};
}
async function own(tx:Transaction,id:Member){
  const {rows:[row]}=await tx.query<{mailbox:Saved[]|null}>('SELECT mailbox FROM participants WHERE id=$1',[id]);
  return row.mailbox??[];
}
function save(tx:Transaction,id:Member,letters:Saved[]){
  return tx.query('UPDATE participants SET mailbox=$2::jsonb WHERE id=$1',[id,JSON.stringify(letters)]);
}
function project(row:Saved,ordinal:number,now:number):Letter{
  // Removed letters keep their slot. Only the sender sees the serial while pending.
  return row.deliverAt>now
    ? {id:row.id,deliverAt:row.deliverAt,status:'pending',serial:ordinal}
    : {id:row.id,deliverAt:row.deliverAt,status:'sent'};
}
export function createMail(db:PGlite,clock:()=>number){
  function locked<T>(digest:string,fn:(tx:Transaction,id:Member,now:number)=>Promise<T>){
    return db.transaction(async tx=>{
      const id=await lockSession(tx,digest);
      if(id!=='a'&&id!=='b')return 'unauthorized' as const;
      await lockRoom(tx);
      return fn(tx,id,clock());
    });
  }
  return {
    mailbox(digest:string){
      return locked(digest,async(tx,id,now):Promise<Mailbox>=>{
        // Exclude sealed letters, cancellation records, request IDs and bodies in SQL.
        const {rows}=await tx.query<{id:string;deliverAt:number;mine:boolean;ordinal:number}>(`
          SELECT item->>'id' AS id,(item->>'deliverAt')::bigint::float8 AS "deliverAt",p.id=$1 AS mine,ordinal::int AS ordinal
          FROM participants p CROSS JOIN LATERAL jsonb_array_elements(p.mailbox) WITH ORDINALITY AS entries(item,ordinal)
          WHERE item->>'text' IS NOT NULL AND (p.id=$1 OR (item->>'deliverAt')::bigint<=$2)
          ORDER BY "deliverAt" DESC,item->>'id'`,[id,now]);
        const {rows:[{count}]}=await tx.query<{count:number}>('SELECT coalesce(jsonb_array_length(mailbox),0) AS count FROM participants WHERE id=$1',[id]);
        const items=rows.map(({id,deliverAt,mine,ordinal}):Letter=>deliverAt>now
          ? {id,deliverAt,status:'pending',serial:ordinal}
          : {id,deliverAt,status:mine?'sent':'received'});
        return {now,items,available:Math.min(MAIL_ATTEMPTS-count,MAIL_LIMIT-rows.filter(r=>r.mine).length)};
      });
    },
    openLetter(digest:string,key:string){
      return locked(digest,async(tx,_id,now)=>{
        const {rows:[row]}=await tx.query<{text:string}>(`SELECT item->>'text' AS text FROM participants p
          CROSS JOIN LATERAL jsonb_array_elements(p.mailbox) WITH ORDINALITY AS entries(item,ordinal)
          WHERE item->>'id'=$1 AND item->>'text' IS NOT NULL AND (item->>'deliverAt')::bigint<=$2`,[key,now]);
        return row??'missing';
      });
    },
    postLetter(digest:string,input:SendLetter){
      return locked(digest,async(tx,id,now)=>{
        if(!sendLetter(input))return 'invalid' as const;
        const letters=await own(tx,id);
        const old=letters.find(row=>row.requestId===input.requestId);
        if(old){
          if(old.text!==input.text||input.schedule!==(old.deliverAt===old.createdAt?null:beijingTime(old.deliverAt)))return 'conflict' as const;
          return {item:project(old,letters.indexOf(old)+1,now),changed:false};
        }
        const deliverAt=input.schedule===null?now:scheduledTime(input.schedule);
        if(input.schedule!==null&&deliverAt<=now)return 'late' as const;
        if(letters.length>=MAIL_ATTEMPTS||letters.filter(l=>l.text!==null).length>=MAIL_LIMIT)return 'full' as const;
        const row={id:crypto.randomUUID(),requestId:input.requestId,createdAt:now,deliverAt,text:input.text};
        await save(tx,id,[...letters,row]);
        return {item:project(row,letters.length+1,now),changed:true};
      });
    },
    mailReceipt(digest:string,requestId:string){
      return locked(digest,async(tx,id,now)=>{
        const letters=await own(tx,id);
        const row=letters.find(entry=>entry.requestId===requestId);
        return row?.text?project(row,letters.indexOf(row)+1,now):{status:row?'cancelled':'missing'};
      });
    },
    cancelLetter(digest:string,key:string){
      return locked(digest,async(tx,id,now)=>{
        const letters=await own(tx,id);
        const row=letters.find(item=>item.id===key);
        if(!row)return 'missing' as const;
        if(row.text===null)return {changed:false};
        if(row.deliverAt===row.createdAt||now>=row.deliverAt)return 'late' as const;
        row.text=null;
        await save(tx,id,letters);
        return {changed:true};
      });
    },
    mailReminder(digest:string,action?:ReminderAction){
      return locked(digest,async(tx,id,now)=>{
        const {rows:[row]}=await tx.query<{mail_reminder:Preference|null}>('SELECT mail_reminder FROM participants WHERE id=$1',[id]);
        const {rows:[anniversary]}=await tx.query<Anniversary>('SELECT date,revision FROM anniversary WHERE room=1 FOR UPDATE');
        const today=beijingTime(now).slice(0,10);
        const current=reminder(anniversary,row.mail_reminder,today);
        if(!action)return current;
        if(!reminderAction(action)||!anniversary.date||action.anniversaryRevision!==anniversary.revision||
          action.revision!==current.revision||(action.action==='enable')===current.enabled||
          (action.action==='seen'&&action.date!==current.due))return 'conflict' as const;
        const next={revision:current.revision+1,anniversaryRevision:anniversary.revision,
          from:action.action==='enable'?today:action.action==='disable'?null:row.mail_reminder!.from,
          seen:action.date??null};
        await tx.query('UPDATE participants SET mail_reminder=$2::jsonb WHERE id=$1',[id,JSON.stringify(next)]);
        return reminder(anniversary,next,today);
      });
    },
  };
}
