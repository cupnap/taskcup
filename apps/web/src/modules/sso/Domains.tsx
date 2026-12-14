import {useState} from 'react';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge, Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';
import {DirectoryControls, useSsoDirectory} from './Directory';
import type {Domain, Idp} from './types';

const endpoint = '/admin/sso/domains';
export function Domains() {
  const {t,date} = useText();
  const [version,refresh] = useState(0);
  const [editing,setEditing] = useState<Domain|'new'>();
  const list = useSsoDirectory<Domain>('domains',version);
  const task = useTask();
  return <section className="panel sso-panel" aria-labelledby="sso-domains">
    <div className="sso-heading"><h2 id="sso-domains">{t('sso.domains')}</h2>
      <button className="btn primary" onClick={()=>setEditing('new')}><Icon name="plus"/>{t('sso.addDomain')}</button></div>
    <DirectoryControls {...list.controls} />
    <Notice error={task.error ?? list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="muted">{t(list.filtered?'sso.noMatches':'sso.emptyDomains')}</p>}
    {list.items.length>0 && <ul className="security-records">{list.items.map(row=><li key={row.id} className="security-record">
      <div className="security-record-content"><strong dir="ltr">{row.name}</strong>
        <div className="sso-detail"><Badge variant={row.verified?'live':''} text={t(row.verified?'sso.verified':'sso.pending')} /></div>
        {row.approved && <span className="muted">{t('sso.approvedBadge')}</span>}
        {row.verificationExpiresAt && <small>{t('sso.verifyBefore',{date:date(row.verificationExpiresAt)})}</small>}</div>
      <div className="button-row"><button className="btn" onClick={()=>setEditing(row)}>{t('sso.edit')}</button>
        <button className="text-btn" disabled={task.busy} onClick={()=>{
          if (window.confirm(t('sso.confirmRemove',{name:row.name}))) void task.run(async ()=>{
            await command(endpoint+'/'+row.id,'DELETE');refresh(v=>v+1);
          });
        }}>{t('sso.remove')}</button></div>
    </li>)}</ul>}
    {list.hasMore && <button className="text-btn" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
    {editing && <DomainEditor key={editing==='new'?'new':editing.id+String(editing.verified)} item={editing==='new'?undefined:editing}
      close={()=>setEditing(undefined)} saved={row=>{setEditing(row);refresh(v=>v+1);}} />}
  </section>;
}

function DomainEditor({item,close,saved}:{item?:Domain;close:()=>void;saved:(row?:Domain)=>void}) {
  const {t} = useText();
  const task = useTask();
  const [claimed,setClaimed] = useState(item?.claimed ?? false);
  const [providerId,setProviderId] = useState(item?.providerId ?? '');
  const providers = usePages<Idp>(item?.verified ? '/admin/sso/providers':null);
  return <SecurityDialog title={item?.name ?? t('sso.addDomain')} busy={task.busy} close={close}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void task.run(async ()=>{
        if (!item) saved(await command<Domain>(endpoint,'POST',{name:data.get('domain'),approved:data.has('approved')}));
        else {
          await command(endpoint+'/'+item.id,'PUT',{approved:data.has('approved'),claimed:data.has('claimed'),providerId:data.get('providerId') || null});
          saved();
        }
      });
    }}>
      {!item ? <Input label={t('sso.domain')} name="domain" dir="ltr" placeholder={t('sso.exampleDomain')} maxLength={253} data-dialog-focus required /> :
        item.verified ? <>
          {item.verificationExpiresAt && <><p className="muted">{t('sso.dnsHelp')}</p>
            <Input dir="ltr" label={t('sso.dnsName')} readOnly value={'_taskcup-verification.'+item.name} />
            <Field label={t('sso.dnsValue')}><textarea dir="ltr" readOnly rows={2} value={item.challenge} /></Field>
            <button className="btn" type="button" disabled={task.busy} onClick={()=>void task.run(async ()=>{
              saved(await command<Domain>(endpoint+'/'+item.id+'/verify','POST'));
            })}>{t('sso.verify')}</button></>}
          <label className="security-check"><input type="checkbox" name="claimed" checked={claimed} onChange={event=>setClaimed(event.target.checked)} />{t('sso.claimed')}</label>
          <Field label={t('sso.route')}><select name="providerId" disabled={!claimed} value={providerId} onChange={event=>setProviderId(event.target.value)}>
            <option value="">{t('sso.noRoute')}</option>
            {providerId && !providers.items.some(p=>p.id===providerId) && <option value={providerId}>{t('sso.assignedProvider')}</option>}
            {providers.items.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select></Field>
          <Notice error={providers.error} />
          {providers.hasMore && <button className="text-btn" type="button" disabled={providers.busy} onClick={providers.more}>{t('workspace.more')}</button>}
        </> : <>
          <p className="muted">{t('sso.dnsHelp')}</p>
          <Input dir="ltr" label={t('sso.dnsName')} readOnly value={'_taskcup-verification.'+item.name} data-dialog-focus />
          <Field label={t('sso.dnsValue')}><textarea dir="ltr" readOnly rows={2} value={item.challenge} /></Field>
          <div><button type="button" className="btn" disabled={task.busy} onClick={()=>void task.run(async ()=>{
            saved(await command<Domain>(endpoint+'/'+item.id+'/verify','POST'));
          })}>{t('sso.verify')}</button></div>
        </>}
      <label className="security-check"><input type="checkbox" name="approved" defaultChecked={item?.approved} />{t('sso.approved')}</label>
      <small className="muted">{t('sso.approvedHelpAdmin')}</small>
      <Notice {...task} />
      <div className="button-row"><button className="btn primary" disabled={task.busy}>{t(!item?'sso.addDomain':'workspace.save')}</button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.close')}</button></div>
    </form>
  </SecurityDialog>;
}
