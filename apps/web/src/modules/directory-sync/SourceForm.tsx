import {useId,useState} from 'react';
import {Link} from 'react-router-dom';
import {directorySyncSourceInputSchema,type DirectoryEntry,type DirectorySyncSettings,type DirectorySyncSource} from '@taskcup/shared';
import {send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {Field,Input,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {PickEntry} from '../permissions/controls';

export const sourcePath = '/directory-sync/sources';
const providers = ['scim','ldap','google','crowd'] as const;
type Provider = (typeof providers)[number];
type Settings<P extends Provider> = Extract<DirectorySyncSettings,{provider:P}>['config'];
const advancedAttributes = [
  'userBaseDn','groupBaseDn','userFilter','groupFilter','userIdAttribute','userNameAttribute',
  'emailAttribute','displayNameAttribute','groupIdAttribute','groupNameAttribute','memberAttribute',
] as const;

function value(data:FormData,name:string) {
  const field = data.get(name);
  return typeof field==='string' && field.trim() ? field : undefined;
}

function providerConfig(provider:Provider,data:FormData) {
  const fields = {
    scim:[],
    ldap:['url','bindDn','baseDn','vendor','mode',...advancedAttributes,'kerberosRealm','kerberosDomain'],
    google:['delegatedAdmin','clientEmail','customer','apiUrl','tokenUrl'],
    crowd:['url','application','ssoCookie'],
  }[provider];
  return Object.assign(Object.fromEntries(fields.map(name=>[name,value(data,name)])),
    provider==='ldap' || provider==='crowd' ? {nested:data.has('nested')} : {});
}

export function SourceForm({source,done,cancel}:{source?:DirectorySyncSource;done:(source:DirectorySyncSource)=>void;cancel:()=>void}) {
  const {t} = useText();
  const title = useId();
  const task = useTask();
  const [enabled,setEnabled] = useState(source?.enabled ?? false);
  const [provider,setProvider] = useState<Provider>(source?.provider ?? 'scim');
  const initialAccount = source?.provider==='scim' ? {id:source.serviceAccountId,name:t('directory-sync.currentAccount')} : undefined;
  const [account,setAccount] = useState<DirectoryEntry|undefined>(initialAccount);
  const showConnections = provider!=='scim';
  return <form className="panel directory-sync-panel" aria-labelledby={title} onSubmit={event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const credential = data.get('secret');
    const input = {
      provider,name:value(data,'name'),enabled:data.has('enabled'),
      intervalMinutes:showConnections?Number(data.get('intervalMinutes')):source?.intervalMinutes,
      maxDeactivationPercent:Number(data.get('maxDeactivationPercent')),
      config:providerConfig(provider,data),
      ...(provider==='scim'?{serviceAccountId:account?.id}:{secret:typeof credential==='string' && credential ? credential : undefined}),
    };
    void task.run(async()=>done(await send<DirectorySyncSource>(
      source?sourcePath+'/'+source.id:sourcePath,source?'PUT':'POST',directorySyncSourceInputSchema,input,
    )));
  }}>
    <h2 id={title}>{t(source?'directory-sync.editSource':'directory-sync.newSource')}</h2>
    <div className="directory-sync-fields">
      <Input label={t('directory-sync.sourceName')} name="name" defaultValue={source?.name} maxLength={120} required autoFocus />
      <Field label={t('directory-sync.provider')}><select value={provider} disabled={!!source}
        onChange={event=>setProvider(providers.find(option=>option===event.target.value) ?? 'scim')}>
        {providers.map(option=><option key={option} value={option}>{t(`directory-sync.provider.${option}`)}</option>)}
      </select></Field>
    </div>
    <label className="directory-sync-check"><input type="checkbox" name="enabled" checked={enabled} onChange={event=>setEnabled(event.target.checked)} />
      {t('directory-sync.enabledField')}</label>
    {provider==='scim' && <div className="directory-sync-connection">
      <PickEntry path="/service-accounts" label={t('directory-sync.account')} value={account?.id ?? ''}
        onChange={entry=>setAccount(entry.id?entry:undefined)} initial={account} />
      <Link to="/admin/service-accounts">{t('directory-sync.serviceAccountLink')}</Link>
    </div>}
    {showConnections && <fieldset className="directory-sync-fieldset" key={provider}>
      <legend>{t('directory-sync.connection')}</legend>
      {provider==='ldap' && <LdapFields config={source?.provider==='ldap'?source.config:undefined} sourceId={source?.id} />}
      {provider==='google' && <GoogleFields config={source?.provider==='google'?source.config:undefined} />}
      {provider==='crowd' && <CrowdFields config={source?.provider==='crowd'?source.config:undefined} />}
      <SecretField privateKey={provider==='google'} configured={source?.credentialConfigured ?? false} required={enabled} />
    </fieldset>}
    <div className="directory-sync-fields">
      {showConnections && <Input label={t('directory-sync.interval')} name="intervalMinutes" type="number" min={5} max={1440}
        defaultValue={source?.intervalMinutes ?? 60} required />}
      <Input label={t(showConnections?'directory-sync.protection':'directory-sync.scimProtection')}
        name="maxDeactivationPercent" type="number" min={0} max={100}
        defaultValue={source?.maxDeactivationPercent ?? 20}
        hint={showConnections?'directory-sync.protectionHelp':'directory-sync.scimProtectionHelp'} required />
    </div>
    <Notice error={task.error} />
    <div className="button-row">
      <button className="btn primary" disabled={task.busy || (provider==='scim' && !account?.id)}>{t('workspace.save')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

function SecretField({privateKey,configured,required}:{privateKey:boolean;configured:boolean;required:boolean}) {
  const {t} = useText();
  const props = {name:'secret',maxLength:16384,required:required&&!configured,autoComplete:'off',spellCheck:false};
  const hint:MessageKey|undefined = configured?'directory-sync.secretSet':undefined;
  return privateKey
    ? <Field label={t('directory-sync.privateKey')} hint={hint}><textarea dir="ltr" {...props} rows={4} /></Field>
    : <Input label={t('directory-sync.credential')} hint={hint} {...props} type="password" autoComplete="new-password" />;
}

function LdapFields({config,sourceId}:{config?:Settings<'ldap'>;sourceId?:string}) {
  const {t} = useText();
  const endpoint = sourceId && '/api/directory-sync/windows/'+sourceId;
  return <>
    <div className="directory-sync-fields">
      <Input label={t('directory-sync.ldapUrl')} name="url" type="url" maxLength={1024} defaultValue={config?.url} required />
      <Field label={t('directory-sync.vendor')}><select name="vendor" defaultValue={config?.vendor ?? 'ldap'}>
        <option value="ldap">{t('directory-sync.vendorLdap')}</option>
        <option value="ad">{t('directory-sync.vendorAd')}</option>
      </select></Field>
      <Input label={t('directory-sync.bindDn')} name="bindDn" dir="ltr" maxLength={1024} defaultValue={config?.bindDn} required />
      <Input label={t('directory-sync.baseDn')} name="baseDn" dir="ltr" maxLength={1024} defaultValue={config?.baseDn} required />
      <Field label={t('directory-sync.mode')}><select name="mode" defaultValue={config?.mode ?? 'read-only'}>
        {(['read-only','local-groups','read-write'] as const).map(mode=>
          <option key={mode} value={mode}>{t(`directory-sync.mode.${mode}`)}</option>)}
      </select></Field>
    </div>
    <NestedImport defaultChecked={config?.nested ?? true} />
    <details className="directory-sync-advanced"><summary>{t('directory-sync.ldapAdvanced')}</summary>
      <div className="directory-sync-fields">{advancedAttributes.map(field=>
        <Input key={field} label={t(`directory-sync.${field}`)} name={field} dir="ltr" maxLength={1024} defaultValue={config?.[field]} />
      )}</div>
    </details>
    <details className="directory-sync-advanced"><summary>{t('directory-sync.windows')}</summary>
      <p className="muted">{t('directory-sync.windowsHelp',{key:'DIRECTORY_PROXY_HMAC_KEY'})}</p>
      {endpoint && <code dir="ltr">{endpoint}</code>}
      <div className="directory-sync-fields">
        <Input label={t('directory-sync.kerberosRealm')} name="kerberosRealm" dir="ltr" maxLength={253} defaultValue={config?.kerberosRealm} />
        <Input label={t('directory-sync.kerberosDomain')} name="kerberosDomain" dir="ltr" maxLength={253} defaultValue={config?.kerberosDomain} />
      </div>
    </details>
  </>;
}

function GoogleFields({config}:{config?:Settings<'google'>}) {
  const {t} = useText();
  return <>
    <div className="directory-sync-fields">
      <Input label={t('directory-sync.delegatedAdmin')} name="delegatedAdmin" type="email" maxLength={254}
        defaultValue={config?.delegatedAdmin} required />
      <Input label={t('directory-sync.clientEmail')} name="clientEmail" type="email" maxLength={254}
        defaultValue={config?.clientEmail} required />
      <Input label={t('directory-sync.customer')} name="customer" dir="ltr" maxLength={128} defaultValue={config?.customer} />
    </div>
    <details className="directory-sync-advanced"><summary>{t('directory-sync.googleAdvanced')}</summary>
      <div className="directory-sync-fields">
        <Input label={t('directory-sync.apiUrl')} name="apiUrl" type="url" maxLength={1024} defaultValue={config?.apiUrl} />
        <Input label={t('directory-sync.tokenUrl')} name="tokenUrl" type="url" maxLength={1024} defaultValue={config?.tokenUrl} />
      </div>
    </details>
  </>;
}

function CrowdFields({config}:{config?:Settings<'crowd'>}) {
  const {t} = useText();
  return <>
    <div className="directory-sync-fields">
      <Input label={t('directory-sync.crowdUrl')} name="url" type="url" maxLength={1024} defaultValue={config?.url} required />
      <Input label={t('directory-sync.application')} name="application" dir="ltr" maxLength={128} defaultValue={config?.application} required />
      <Input label={t('directory-sync.ssoCookie')} hint="directory-sync.ssoCookieHelp" name="ssoCookie" dir="ltr"
        maxLength={80} pattern="[A-Za-z0-9._\-]+" defaultValue={config?.ssoCookie} />
    </div>
    <NestedImport defaultChecked={config?.nested ?? true} />
  </>;
}

function NestedImport({defaultChecked}:{defaultChecked:boolean}) {
  const {t} = useText();
  return <label className="directory-sync-check"><input type="checkbox" name="nested" defaultChecked={defaultChecked} />
    {t('directory-sync.importNested')}</label>;
}
