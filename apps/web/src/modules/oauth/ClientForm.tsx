import {useState} from 'react';
import {Link} from 'react-router-dom';
import {projectFunctionScopes,type User} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {withoutIncludedFunctions} from '../integrations/project-functions';
import {ScopeFields} from '../integrations/ScopeFields';
import {CredentialNotice} from './CredentialNotice';
import {lines,scopeLabels,type Client,type OAuthScope} from './model';

const serviceScopes:readonly OAuthScope[]=['read','write','project:admin',...projectFunctionScopes];

export function ClientForm({client,close,saved}:{client?:Client;close:()=>void;saved:(item:Client&{secret?:string})=>void}) {
  const {t}=useText();
  const {user}=useSession();
  const task=useTask();
  const [machine,setMachine]=useState(!!client?.serviceAccountId);
  const [accountQuery,searchAccounts]=useState('');
  const accounts=usePages<User>(machine&&!client?'/service-accounts?'+new URLSearchParams({q:accountQuery}):null);
  const [selected,select]=useState<OAuthScope[]>(client?.scopes??['read']);
  const offered=(Object.keys(scopeLabels) as OAuthScope[]).filter(scope=>!machine||serviceScopes.includes(scope));
  return <form className="panel oauth-form" onSubmit={event=>{
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const values={
      name:form.get('name'),redirectUris:lines(form.get('redirectUris')),scopes:withoutIncludedFunctions(offered.filter(scope=>selected.includes(scope))),
      distributed:client?.dynamicRegistration?undefined:!machine&&form.has('distributed'),clientUri:form.get('clientUri')||null,
    };
    void task.run(async()=>{
      const result=client
        ?await command<Client>('/oauth/clients/'+client.id,'PATCH',values)
        :await command<Client&{secret?:string}>('/oauth/clients','POST',{...values,authMethod:form.get('method'),
          serviceAccountId:machine?form.get('serviceAccountId'):undefined});
      saved(result);
    });
  }}>
    <h2>{t(client?'oauth.edit':'oauth.register')}</h2>
    <div className="oauth-grid">
      <Input name="name" label={t('oauth.name')} defaultValue={client?.name} maxLength={120} required autoFocus/>
      <Input name="clientUri" label={t('oauth.site')} defaultValue={client?.clientUri??''} type="url" maxLength={2048}/>
    </div>
    {!client&&<div className="oauth-grid">
      {user?.actions?.includes('tokens.accounts')&&<Field label={t('oauth.audience')}><select value={machine?'service':'user'}
        onChange={e=>setMachine(e.target.value==='service')}><option value="user">{t('oauth.user')}</option>
        <option value="service">{t('oauth.bot')}</option></select></Field>}
      <Field label={t('oauth.method')}><select key={String(machine)} name="method" defaultValue="client_secret_basic">
        <option value="client_secret_basic">{t('oauth.basic')}</option><option value="client_secret_post">{t('oauth.post')}</option>
        {!machine&&<option value="none">{t('oauth.none')}</option>}</select></Field>
    </div>}
    {machine&&!client&&<div className="oauth-group">
      <Input type="search" label={t('integrations.searchAccounts')} value={accountQuery} maxLength={120} onChange={e=>searchAccounts(e.target.value)}/>
      <Field label={t('oauth.bot')} hint="oauth.bindingHelp"><select name="serviceAccountId" defaultValue="" required>
        <option value="">{t('oauth.chooseBot')}</option>{accounts.items.filter(x=>x.active).map(account=><option value={account.id} key={account.id}>{account.name}</option>)}
      </select></Field>
      <Notice error={accounts.error}/>{accounts.hasMore&&<button type="button" className="text-btn" disabled={accounts.busy} onClick={accounts.more}>{t('workspace.more')}</button>}
      <Link to="/admin/service-accounts">{t('integrations.accounts')}</Link>
    </div>}
    {!machine&&<Field label={t('oauth.callback')} hint="oauth.callbackHelp"><textarea dir="ltr" name="redirectUris" required rows={2}
      defaultValue={client?.redirectUris.join('\n')} placeholder={t('oauth.callbackExample')} autoCapitalize="off" spellCheck={false}/></Field>}
    <ScopeFields className="oauth-scopes" legend={t('oauth.access')} offered={offered} selected={selected} label={scope=>t(scopeLabels[scope])}
      toggle={(scope,checked)=>select(current=>checked?[...current,scope]:current.filter(item=>item!==scope))}/>
    {!machine&&<label className="oauth-check"><input name="distributed" type="checkbox" disabled={client?.dynamicRegistration} defaultChecked={client?.distributed}/>{t('oauth.distributed')}</label>}
    {client&&<p className="muted">{t('oauth.editHelp')}</p>}
    <CredentialNotice task={task}/>
    <div className="button-row"><button className="btn primary" disabled={task.busy}>{t(client?'workspace.save':'oauth.create')}</button>
      <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button></div>
  </form>;
}
