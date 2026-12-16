import {useState} from 'react';
import {Link} from 'react-router-dom';
import type {PeerSite,PeerSyncConfig,PeerSyncCredential} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge,Field,Input,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {issueFormText} from '../issues/api';
import {oauthMethod,siteForm} from './site-providers';

export function readSiteCredential(data:FormData):PeerSyncCredential|undefined {
  const value=(name:string)=>issueFormText(data,name);
  switch (value('credentialKind')) {
    case 'token': return {kind:'token',token:value('token'),...data.has('email')&&{email:value('email'),cloudId:value('cloudId')||undefined},
      ...data.has('apiKey')&&{apiKey:value('apiKey')}};
    case 'jira-oauth': return {kind:'jira-oauth',clientId:value('clientId'),clientSecret:value('clientSecret')};
    case 'taskcup-oauth': return {kind:'taskcup-oauth'};
  }
}

export function SiteCredentials({config,site,path,busy,redirectUri}:{config:PeerSyncConfig|null;site:PeerSite;
  path:string;busy:boolean;redirectUri:string|null}) {
  const {t}=useText();
  const task=useTask();
  const [method,setMethod]=useState<PeerSyncCredential['kind']>(config?.authentication??'token');
  const fields=siteForm(site.provider);
  const oauth=oauthMethod(site.provider);
  const [replace,setReplace]=useState(config===null);
  const credentialRequired=replace || config?.authentication!==method;
  function authorize() {
    if (!config) return;
    void task.run(async()=>{
      const {url}=await command<{url:string}>(path+'/authorize','POST',{version:config.version});
      window.location.assign(url);
    });
  }
  return <fieldset className="peer-sync-fieldset">
      <legend>{t('peer-sync.authentication')}</legend>
      {credentialRequired&&<input type="hidden" name="credentialKind" value={method}/>}
      <Field label={t('peer-sync.method')}>
        <select value={method} onChange={event=>setMethod(event.target.value as PeerSyncCredential['kind'])}>
          <option value="token">{t(fields.tokenLabel??'peer-sync.token')}</option>
          {oauth&&<option value={oauth}>{t('peer-sync.oauthMethod')}</option>}
        </select>
      </Field>
      {credentialRequired&&method==='token'&&<>
        {site.provider==='jira-cloud'&&<>
          <Input type="email" name="email" label={t('peer-sync.cloudEmail')} maxLength={254} required/>
          <Input name="cloudId" label={t('peer-sync.cloudId')} maxLength={36}/>
        </>}
        {fields.apiKey&&<Input dir="ltr" name="apiKey" label={t('peer-sync.apiKey')} hint="peer-sync.trelloKeyHelp" autoComplete="off" maxLength={100} required/>}
        <Input type="password" name="token" label={t(fields.tokenLabel??'peer-sync.token')} hint={fields.tokenHint} autoComplete="off" maxLength={8192} required/>
      </>}
      {fields.writebackHint&&<p className="muted">{t(fields.writebackHint)}</p>}
      {credentialRequired&&method==='jira-oauth'&&<>
        <Input dir="ltr" name="clientId" label={t('peer-sync.clientId')} maxLength={100} required/>
        <Input type="password" name="clientSecret" label={t('peer-sync.clientSecret')} autoComplete="off" maxLength={8192} required/>
      </>}
      {method==='taskcup-oauth'&&<p className="muted">{t('peer-sync.taskcupAuthHelp')} <Link to="/profile/oauth?section=peers">{t('peer-sync.profilePeers')}</Link></p>}
      {config?.authentication===method&&method!=='taskcup-oauth'&&<label className="peer-sync-toggle">
        <input type="checkbox" checked={replace} onChange={event=>setReplace(event.target.checked)}/>{t('peer-sync.replaceCredential')}
      </label>}
      {redirectUri&&method==='jira-oauth'&&<Input label={t('peer-sync.redirect')} value={redirectUri} readOnly/>}
      {config?.authentication==='jira-oauth'&&method==='jira-oauth'&&
        <div className="button-row">
          <Badge text={t(`peer-sync.authorization.${config.authorization}`)}/>
          <button type="button" className="btn" onClick={authorize} disabled={!(config.enabled||site.projectSync||site.projectSyncSetup)||busy||task.busy||credentialRequired}>
            {t('peer-sync.authorize')}
          </button>
        </div>
      }
      <Notice error={task.error}/>
    </fieldset>;
}
