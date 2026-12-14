import { useState } from 'react';
import { Link } from 'react-router-dom';
import { createServiceAccountSchema, updateServiceAccountSchema, type User } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Input, Loading, Notice, Title } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { usePages, useTask } from '../../ui/hooks';
import { TokenManager } from './Tokens';

export function Accounts() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('tokens.accounts');
  const [version,refresh] = useState(0);
  const [creating,setCreating] = useState(false);
  const [selected,select] = useState<string>();
  const [query,search] = useState('');
  const path = '/service-accounts';
  const accounts = usePages<User>(allowed ? path+'?'+new URLSearchParams({q:query}) : null,version);
  const task = useTask();
  const account = accounts.items.find(item=>item.id===selected);
  return <>
    <Title title={t('integrations.accounts')}>{allowed && !creating && <button className="btn primary"
      onClick={()=>setCreating(true)}><Icon name="plus"/>{t('integrations.newAccount')}</button>}</Title>
    {!allowed ? <Notice error="FORBIDDEN"/> : <>
      {creating && <form className="panel stack int-form" onSubmit={event=>{
        event.preventDefault();
        const name = new FormData(event.currentTarget).get('name');
        void task.run(async()=>{
          const created = await send<User>(path,'POST',createServiceAccountSchema,{name});
          setCreating(false); search(created.name); select(created.id); refresh(v=>v+1);
        });
      }}><Input name="name" label={t('integrations.name')} required autoFocus maxLength={120}/>
        <div className="button-row"><button className="btn primary" disabled={task.busy}>{t('integrations.newAccount')}</button>
          <button className="btn" type="button" onClick={()=>setCreating(false)}>{t('workspace.cancel')}</button></div></form>}
      <div className="int-account-tools">
        <Input label={t('integrations.searchAccounts')} type="search" value={query} onChange={e=>search(e.target.value)} maxLength={120}/>
        <Link to="/admin/tokens">{t('integrations.allTokens')}</Link>
      </div>
      <Notice {...task}/><Notice error={accounts.error}/>
      {!accounts.loaded && !accounts.error && <Loading/>}
      {accounts.loaded && !accounts.items.length && <EmptyState icon="bot" title={t('integrations.emptyAccounts')} hint={t('integrations.emptyAccountsHelp')}/>}
      {accounts.items.length>0 && <div className="table-panel int-table"><table><thead><tr>
        <th>{t('identity.account')}</th><th>{t('projects.status')}</th><th>{t('integrations.actions')}</th>
      </tr></thead><tbody>{accounts.items.map(person=><tr key={person.id}>
        <td><div className="person"><span className="avatar" aria-hidden="true"><Icon name="bot"/></span><div><strong>{person.name}</strong><small>{t('integrations.bot')}</small></div></div></td>
        <td data-label={t('projects.status')}><Badge variant={person.active?'live':'neutral'} text={t(person.active?'identity.activeUser':'identity.inactiveUser')}/></td>
        <td><div className="button-row"><button className="btn" aria-expanded={selected===person.id}
          onClick={()=>select(selected===person.id?undefined:person.id)}>{t('integrations.tokens')}</button>
          <button className={person.active?'btn danger':'btn'} disabled={task.busy} onClick={()=>{
            if (person.active && !window.confirm(t('integrations.confirmDisable',{name:person.name}))) return;
            void task.run(async()=>{
              await send<User>(path+'/'+person.id,'PATCH',updateServiceAccountSchema,{active:!person.active});
              refresh(v=>v+1);
            });
          }}>{t(person.active?'integrations.disable':'integrations.enable')}</button></div></td>
      </tr>)}</tbody></table></div>}
      {accounts.hasMore && <button className="btn more" disabled={accounts.busy} onClick={accounts.more}>{t('workspace.more')}</button>}
      {account && <section key={account.id} className="int-account-tokens">
        <div className="page-heading"><h2>{t('integrations.accountTokens',{name:account.name})}</h2>
          <button className="icon-btn" aria-label={t('integrations.close')} onClick={()=>select(undefined)}><Icon name="close"/></button></div>
        <TokenManager monitoringScope issuePath={account.active ? path+'/'+account.id+'/tokens' : undefined}
          listPath={'/admin/tokens?ownerId='+account.id} revokePath="/admin/tokens" emptyHint="integrations.emptyAccountTokensHelp" provisionScope/>
      </section>}
    </>}
  </>;
}
