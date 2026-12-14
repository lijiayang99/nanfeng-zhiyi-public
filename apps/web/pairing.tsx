import { useEffect, useState, type FormEvent } from 'react';
import type { Room } from '../../packages/contracts/chat.ts';
import { ApiError, request } from './api.ts';
import { Avatar, Icon } from './art.tsx';
import './pairing.css';

type LoginSettings = { a:string; b:string; revision:number };
const path = 'session/login-settings';

export function SharedLogin({room,expired}: {room:Room; expired():void}) {
  const [settings,setSettings] = useState<LoginSettings>();
  const [editing,setEditing] = useState(false);
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [show,setShow] = useState(false);
  const people = [room.me,room.peer].sort((a,b) => a.id.localeCompare(b.id));

  async function load() {
    setError('');
    try {
      const state = await request<LoginSettings>(path);
      setSettings(state);
      setEditing(!state.revision);
    } catch (e) {
      if (e instanceof ApiError && e.status===401) return expired();
      setError('暂时无法读取设置，请重试。');
    }
  }
  useEffect(()=>{ void load(); },[]);

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || busy) return;
    const values = new FormData(event.currentTarget);
    const field = (key:string) => String(values.get(key) ?? '');
    const a = field('a').trim().toUpperCase(), b = field('b').trim().toUpperCase();
    const current = field('current'), password = field('password');
    setNotice('');
    if (!/^[A-Z]{1,12}$/.test(a) || !/^[A-Z]{1,12}$/.test(b) || a===b)
      return setError('两个人的缩写要不同，只用英文字母。');
    if ((!settings.revision || password) && password.trim().length < 8) return setError('共同密码请至少输入 8 位。');
    if (password !== field('confirm')) return setError('两次输入的密码不一致。');
    setError('');
    setBusy(true);
    try {
      const saved = await request<LoginSettings>(path,{method:'PUT',body:JSON.stringify({
        a,b,current,password,revision:settings.revision
      })});
      setSettings(saved);
      setEditing(false);
      setShow(false);
      setNotice('已保存。现在可以用各自的缩写和共同密码登录了。');
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status===401) return expired();
      if (status===409) { await load(); setNotice('设置刚刚有更新，请重新核对。'); return; }
      setError(status===403 ? '请核对当前共同密码。' : status===429 ? '操作较多，请稍后再试。' : '保存失败，请检查输入和网络。');
    } finally { setBusy(false); }
  }
  if (!settings) return error ? <button className="option" onClick={load}>重新读取登录设置</button> : <p>正在读取…</p>;
  return <form key={settings.revision} className="shared-login" data-keep-open={editing || busy} onSubmit={submit}>
    <div className="shared-title"><Icon name="heart" solid size={19}/><h3>两个人的登录设置</h3></div>
    <div className="initials-row">
      {people.map(person => <label key={person.id}>
        <span><Avatar id={person.id} size={29} />{person.name}</span>
        <input name={person.id} className="initials" aria-label={person.name+'的缩写'} autoComplete="off"
          defaultValue={person.id==='a' ? settings.a : settings.b} key={settings.revision + String(editing)}
          required maxLength={12} readOnly={!editing} spellCheck={false} autoCapitalize="characters" />
      </label>)}
    </div>
    <p>各用自己的字母缩写，共用一个密码。知道密码的人可以登录任一身份。</p>
    {editing ? <>
      {!!settings.revision && <input type="password" name="current" placeholder="当前共同密码"
        aria-label="当前共同密码" required autoComplete="current-password" maxLength={128}/>}
      <div className="shared-secret">
        <input type={show?'text':'password'} name="password" aria-label="新共同密码" required={!settings.revision}
          placeholder={settings.revision?'新密码，留空则不改':'共同密码，至少 8 位'} autoComplete="new-password" maxLength={128}/>
        <button type="button" aria-label={show?'隐藏密码':'显示密码'} onClick={()=>setShow(!show)}>
          <Icon name={show?'hide':'eye'} size={20} /></button>
      </div>
      <input type="password" name="confirm" aria-label="确认共同密码" placeholder="再输入一次新密码" autoComplete="new-password" maxLength={128}/>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy?'正在保存…':'保存登录设置'}</button>
      {!!settings.revision && <button type="button" className="option" disabled={busy} onClick={()=>{
        setShow(false); setError(''); setEditing(false); void load();
      }}>取消</button>}
    </> : <button type="button" className="option" onClick={()=>{setNotice('');setEditing(true);}}>修改缩写或密码</button>}
    {notice && <p role="status">{notice}</p>}
  </form>;
}
