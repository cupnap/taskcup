import {useState, type FormEvent} from 'react';
import type {DirectoryEntry} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge, Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';
import {DirectoryControls, useSsoDirectory} from './Directory';
import type {Mapping, Provider} from './types';

const endpoint = '/admin/sso/providers';
const fields = {
  oidc:['issuer','clientId','groupsAttribute'],
  saml:['entityId','entryPoint','certificate','secondaryCertificate','spCertificate','emailAttribute','nameAttribute','groupsAttribute'],
} as const;

function organizationFields(issuer:string) {
  if (issuer==='https://accounts.google.com') return ['googleHostedDomains'] as const;
  if (issuer==='https://slack.com') return ['slackTeamIds','slackEnterpriseIds'] as const;
  if (/^https:\/\/login\.microsoftonline\.com\/(?:[\da-f-]{36}|common|organizations)\/v2\.0$/i.test(issuer)) return ['microsoftTenantIds'] as const;
  return [];
}

export function Providers() {
  const {t} = useText();
  const [version,refresh] = useState(0);
  const list = useSsoDirectory<Provider>('providers',version);
  const [edit,setEdit] = useState<Provider|'new'>();
  const task = useTask();
  return <section className="panel sso-panel" aria-labelledby="sso-providers">
    <div className="sso-heading"><h2 id="sso-providers">{t('sso.providers')}</h2>
      <button className="btn primary" onClick={() => setEdit('new')}><Icon name="plus" />{t('sso.newProvider')}</button>
    </div>
    <DirectoryControls {...list.controls} />
    <Notice error={list.error ?? task.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="muted">{t(list.filtered?'sso.noMatches':'sso.emptyProviders')}</p>}
    {list.items.length > 0 && <ul className="security-records">{list.items.map(item => <li key={item.id} className="security-record">
      <div className="security-record-content"><strong>{item.name}</strong><div className="sso-detail">
        {t(`sso.${item.protocol}`)} <Badge text={t(item.enabled ? 'sso.on':'sso.off')} variant={item.enabled?'live':''} />
      </div></div>
      <div className="button-row"><button className="btn" onClick={() => setEdit(item)}>{t('sso.edit')}</button>
        <button className="text-btn" disabled={task.busy} onClick={() => {
          if (window.confirm(t('sso.confirmRemove',{name:item.name}))) void task.run(async () => {
            await command(endpoint+'/'+item.id,'DELETE');refresh(v=>v+1);
          });
        }}>{t('sso.remove')}</button></div>
    </li>)}</ul>}
    {list.hasMore && <button className="text-btn" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
    {edit && <ProviderEditor item={edit === 'new' ? undefined : edit} close={() => setEdit(undefined)}
      saved={() => {setEdit(undefined);refresh(v=>v+1);}} />}
  </section>;
}

function ProviderEditor({item,close,saved}:{item?:Provider;close:()=>void;saved:()=>void}) {
  const {t} = useText();
  const [protocol,setProtocol] = useState<Provider['protocol']>(item?.protocol ?? 'oidc');
  const presets = {custom:'',google:'https://accounts.google.com',microsoft:'https://login.microsoftonline.com/organizations/v2.0',apple:'https://appleid.apple.com',slack:'https://slack.com',gitlab:'',keycloak:''};
  const [preset,setPreset] = useState<keyof typeof presets>('custom');
  const [issuer,setIssuer] = useState(item?.config.issuer ?? '');
  const [mappings,setMappings] = useState<Mapping[]>(item?.mappings ?? []);
  const groups = usePages<DirectoryEntry>('/permissions/directory/groups');
  const task = useTask();
  const organization = protocol === 'oidc' ? organizationFields(issuer.trim()) : [];
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const config:Record<string,unknown> = Object.fromEntries(fields[protocol].filter(field=>data.get(field)).map(field=>[field,data.get(field)]));
    for (const field of organization) {
      const value = data.get(field);
      if (typeof value !== 'string') continue;
      const ids = [...new Set(value.trim().split(/[\s,]+/).filter(Boolean))];
      if (ids.length) config[field] = ids;
    }
    const skew = data.get('clockSkewSeconds');
    if (protocol === 'saml' && typeof skew === 'string' && skew !== '') config.clockSkewSeconds = Number(skew);
    const secret = data.get('secret');
    void task.run(async () => {
      await command(item ? endpoint+'/'+item.id : endpoint, item ? 'PUT':'POST',{
        name:data.get('name'),protocol,enabled:data.has('enabled'),domainOnly:data.has('domainOnly'),jit:data.has('jit'),config,mappings,
        ...(secret ? {secret}:{}),
      });
      saved();
    });
  }
  const url = item ? window.location.origin + '/api/sso/'+protocol+'/'+item.id : '';
  return <SecurityDialog title={t(item?'sso.editProvider':'sso.newProvider')} busy={task.busy} close={close}>
    <form className="stack sso-form" onSubmit={submit}>
      <Input label={t('workspace.name')} name="name" maxLength={120} defaultValue={item?.name} data-dialog-focus required />
      <Field label={t('sso.protocol')}><select value={protocol} disabled={!!item} onChange={event => setProtocol(event.target.value === 'saml' ? 'saml':'oidc')}>
        <option value="oidc">{t('sso.oidc')}</option><option value="saml">{t('sso.saml')}</option>
      </select></Field>
      {protocol === 'oidc' && !item && <Field label={t('sso.preset')}><select value={preset} onChange={event=>{
        const value = event.target.value as keyof typeof presets;
        setPreset(value); setIssuer(presets[value]);
      }}>
        {Object.keys(presets).map(key=><option value={key} key={key}>{t(`sso.${key as keyof typeof presets}`)}</option>)}
      </select></Field>}
      {fields[protocol].map(field => {
        const label = t(`sso.${field}`);
        if (field === 'issuer') return <Input key={field} label={label} name={field} type="url" value={issuer} required
          readOnly={!!item} onChange={event=>setIssuer(event.target.value)} hint={preset==='microsoft'?'sso.microsoftHelp':
            preset==='gitlab'?'sso.gitlabHelp':preset==='keycloak'?'sso.keycloakHelp':undefined} />;
        const required = ['entityId','entryPoint','certificate','spCertificate','clientId'].includes(field);
        return field === 'certificate' || field === 'secondaryCertificate' || field === 'spCertificate'
          ? <Field key={field} label={label} hint={field === 'secondaryCertificate'?'sso.secondaryCertificateHelp':undefined}>
            <textarea dir="ltr" name={field} rows={3} spellCheck={false} defaultValue={item?.config[field]} required={required} />
          </Field>
          : <Input key={field} dir="ltr" label={label} name={field} defaultValue={item?.config[field]} required={required}
              readOnly={!!item && (field === 'clientId' || field === 'entityId')}
              type={field === 'entryPoint' ? 'url':'text'} />;
      })}
      {protocol === 'saml' && <Input label={t('sso.clockSkewSeconds')} type="number" name="clockSkewSeconds"
        min={0} max={300} step={1} defaultValue={item?.config.clockSkewSeconds ?? 60} hint="sso.clockSkewHelp" />}
      {organization.length > 0 && <fieldset className="sso-groupbox sso-organization"><legend>{t('sso.organizationFilter')}</legend>
        {organization.map(field=><Field key={field} label={t(`sso.${field}`)} hint={`sso.${field}Help`}>
          <textarea dir="ltr" rows={2} name={field} defaultValue={item?.config[field]?.join(', ')} spellCheck={false} autoCapitalize="off" />
        </Field>)}
        <p className="muted">{t('sso.organizationFilterHelp')}</p>
      </fieldset>}
      {protocol === 'oidc' && issuer.trim()==='https://appleid.apple.com' && <p className="muted">{t('sso.appleDomainHelp')}</p>}
      <Field label={t(protocol === 'saml' ? 'sso.privateKey':'sso.secret')} hint={item?.secretConfigured ? 'sso.configured':preset==='apple'?'sso.appleHelp':undefined}>
        {protocol === 'saml' ? <textarea dir="ltr" name="secret" rows={3} required={!item?.secretConfigured} autoComplete="off" spellCheck={false} /> :
          <input name="secret" type="password" autoComplete="new-password" />}
      </Field>
      {item && <div className="stack"><Input dir="ltr" label={t('sso.callback')} readOnly value={url+'/callback'} />
        {protocol === 'saml' && <a href={url+'/metadata'}>{t('sso.metadata')}</a>}</div>}
      <label className="security-check"><input name="enabled" type="checkbox" defaultChecked={item?.enabled} />{t('sso.enabled')}</label>
      <label className="security-check"><input name="jit" type="checkbox" defaultChecked={item?.jit} />{t('sso.jit')}</label>
      <label className="security-check"><input name="domainOnly" type="checkbox" defaultChecked={item?.domainOnly} />{t('sso.domainOnly')}</label>
      <fieldset className="sso-groupbox"><legend>{t('sso.mapping')}</legend>
        {mappings.map((mapping,index) => <div key={index} className="sso-map">
          <Input label={t('sso.externalGroup')} value={mapping.attribute} required maxLength={256}
            onChange={event => setMappings(mappings.map((m,i)=>i===index?{...m,attribute:event.target.value}:m))} />
          <Field label={t('sso.localGroup')}><select required value={mapping.groupId}
            onChange={event => setMappings(mappings.map((m,i)=>i===index?{...m,groupId:event.target.value}:m))}>
            <option value="">{t('sso.choose')}</option>
            {mapping.groupId && !groups.items.some(group=>group.id===mapping.groupId) && <option>{mapping.groupId}</option>}
            {groups.items.map(group=><option key={group.id} value={group.id}>{group.name}</option>)}
          </select></Field>
          <button type="button" className="text-btn" onClick={()=>setMappings(mappings.filter((_,i)=>i!==index))}>{t('sso.remove')}</button>
        </div>)}
        <Notice error={groups.error} />
        {groups.loaded && !groups.items.length && <p className="muted">{t('mfa.groupsNone')}</p>}
        {groups.hasMore && <button type="button" className="text-btn" disabled={groups.busy} onClick={groups.more}>{t('workspace.more')}</button>}
        <button type="button" className="text-btn" disabled={!groups.items.length}
          onClick={()=>setMappings([...mappings,{attribute:'',groupId:''}])}>{t('sso.addMapping')}</button>
      </fieldset>
      <Notice {...task} />
      <div className="button-row"><button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button></div>
    </form>
  </SecurityDialog>;
}
