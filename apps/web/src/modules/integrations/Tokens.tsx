import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { createApiTokenSchema, tokenScopeSchema, type ApiTokenInfo, type TokenScope, type User } from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useSession } from '../../session';
import { useText, type MessageKey } from '../../i18n';
import { EmptyState, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { usePages, useTask } from '../../ui/hooks';
import { TokenVerification } from '../mfa/TokenVerification';
import { useScopeSummary, withoutIncludedFunctions } from './project-functions';
import { ScopeFields } from './ScopeFields';
import { HeaderContextSlot, WorkspaceBreadcrumbs } from '../workspace/header-context';

function TokenSecret({value, close}: {value:string; close:()=>void}) {
  const {t} = useText();
  const input = useRef<HTMLInputElement>(null);
  const [copied,setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      input.current?.select();
      setCopied(document.execCommand('copy'));
    }
  }
  return <section className="panel int-secret">
    <Field label={t('integrations.secret')} hint="integrations.secretHelp">
      <input ref={input} dir="ltr" value={value} readOnly autoComplete="off" spellCheck={false} onFocus={e=>e.target.select()} />
    </Field>
    <div className="button-row">
      <button className="btn" onClick={()=>void copy()}><Icon name="copy"/>{t(copied?'identity.copied':'identity.copy')}</button>
      <button className="text-btn" onClick={close}>{t('integrations.hide')}</button>
    </div>
  </section>;
}

export function TokenManager({issuePath, listPath, revokePath, emptyHint, allOwners=false, systemScope=false, monitoringScope=false, directoryScope=false, provisionScope=false}: {
  issuePath?:string; listPath:string; revokePath:string; emptyHint:MessageKey; allOwners?:boolean; systemScope?:boolean; monitoringScope?:boolean; directoryScope?:boolean; provisionScope?:boolean;
}) {
  const {t,date} = useText();
  const summary = useScopeSummary();
  const [creating,setCreating] = useState(false);
  const [provision,setProvision] = useState(false);
  const [scopes,setScopes] = useState<TokenScope[]>(['read']);
  const [secret,setSecret] = useState('');
  const [version,refresh] = useState(0);
  const list = usePages<ApiTokenInfo>(listPath,version);
  const owners = usePages<User>(allOwners ? '/users' : null);
  const task = useTask();
  const [verifying,setVerifying] = useState(false);
  const [verified,setVerified] = useState(false);
  const available = tokenScopeSchema.options.filter(scope => {
    if (scope === 'system:admin') return systemScope;
    if (scope === 'directory:admin') return directoryScope;
    if (scope === 'monitoring') return monitoringScope;
    return scope !== 'directory:provision';
  });
  async function mutate(action: () => Promise<void>) {
    setVerified(false);
    await task.run(async () => {
      try {
        await action();
      } catch (error) {
        if (error instanceof RequestError && error.code === 'TOKEN_VERIFICATION_REQUIRED') setVerifying(true);
        else throw error;
      }
    });
  }
  return <>
    {issuePath && !creating && <button className="btn primary" onClick={()=>{setCreating(true);setSecret('');setProvision(false);setScopes(['read']);}}>
      <Icon name="plus"/>{t('integrations.create')}
    </button>}
    {issuePath && creating && <form className="panel stack int-form" onSubmit={e=>{
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      void mutate(async()=>{
        const issued = await send<{secret:string}>(issuePath,'POST',createApiTokenSchema,{
          name:data.get('name'),days:Number(data.get('days')),scopes:provision?['directory:provision']:withoutIncludedFunctions(scopes),
        });
        setSecret(issued.secret);
        setCreating(false);
        refresh(v=>v+1);
      });
    }}>
      <div className="int-form-fields">
        <Input label={t('integrations.name')} name="name" maxLength={120} required autoFocus/>
        <Input label={t('integrations.days')} name="days" type="number" defaultValue={90} min={1} max={365} required/>
      </div>
      <ScopeFields className="int-scopes" legend={t('integrations.scopes')} offered={available} selected={provision?[]:scopes} disabled={provision}
        label={scope=>t(`integrations.${scope}`)} hint={t('integrations.scopeAccountHelp',{permission:t('releases.action.releases.manage')})}
        toggle={(scope,checked)=>setScopes(current=>checked
          ? [...current.filter(item=>scope!=='monitoring' || item!=='read'),scope]
          : current.filter(item=>item!==scope))}>
        {provisionScope && <label className="scope-check"><input type="checkbox" checked={provision}
          onChange={event=>setProvision(event.target.checked)}/>{t('integrations.directory:provision')}</label>}
      </ScopeFields>
      <div className="button-row"><button className="btn primary" disabled={task.busy || (!provision && !scopes.length)}>{t('integrations.issue')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={()=>setCreating(false)}>{t('workspace.cancel')}</button></div>
    </form>}
    {verifying && <TokenVerification close={() => setVerifying(false)} confirmed={() => {
      setVerifying(false);
      setVerified(true);
    }} />}
    {verified && <Notice success="mfa.tokenConfirmed" />}
    {secret && <TokenSecret value={secret} close={()=>setSecret('')}/>}
    <Notice {...task}/><Notice error={list.error}/>
    {!list.loaded && !list.error && <Loading/>}
    {list.loaded && !list.items.length && <EmptyState icon="lock" title={t('integrations.emptyTokens')} hint={t(emptyHint)}/>}
    {list.items.length>0 && <div className="table-panel int-table"><table><thead><tr>
      <th>{t('integrations.name')}</th><th>{t('integrations.created')}</th><th>{t('identity.expires')}</th><th>{t('integrations.lastUsed')}</th>
      <th><span className="sr-only">{t('integrations.revoke')}</span></th>
    </tr></thead><tbody>{list.items.map(row=><tr key={row.id}>
      <td><strong>{row.name}</strong><small>{summary(row.scopes,scope=>t(`integrations.${scope}`)).join(', ')}</small>
        {allOwners && <small>{t('integrations.owner')}{' '}{owners.items.find(person=>person.id===row.ownerId)?.name ?? row.ownerId}</small>}</td>
      <td data-label={t('integrations.created')}>{date(row.createdAt)}</td>
      <td data-label={t('identity.expires')}>{date(row.expiresAt)}</td>
      <td data-label={t('integrations.lastUsed')}><span>{row.lastUsedAt ? date(row.lastUsedAt) : t('integrations.never')}
        {row.lastUsedIp && <small dir="ltr">{row.lastUsedIp}</small>}</span></td>
      <td><button className="text-btn danger" disabled={task.busy} onClick={()=>{
        if (window.confirm(t('integrations.confirmRevoke',{name:row.name}))) void mutate(async()=>{
          await command(revokePath+'/'+row.id,'DELETE'); setSecret(''); refresh(v=>v+1);
        });
      }}>{t('integrations.revoke')}</button></td>
    </tr>)}</tbody></table></div>}
    {list.hasMore && <button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </>;
}

export function ProfileTokenLink() {
  const {t} = useText();
  return <section className="panel int-profile-link"><Icon name="lock"/><div>
    <Link to="/profile/tokens">{t('integrations.tokens')}</Link><p>{t('integrations.profileHelp')}</p>
  </div></section>;
}

export function TokensPage({admin=false}: {admin?:boolean}) {
  const {t} = useText();
  const {user} = useSession();
  const actions = user?.actions ?? [];
  const title = admin?'integrations.allTokens':'integrations.tokens';
  const path = admin?'/admin/tokens':'/profile/tokens';
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section={title} administration={admin}/></HeaderContextSlot>
    <Title title={t(title)}><Link className="btn" to="/api-reference"><Icon name="book"/>{t('integrations.docs')}</Link></Title>
    {actions.includes(admin?'tokens.admin':'tokens.self') ? <>
      <p className="int-intro">{t(admin?'integrations.tokenOwnerHelp':'integrations.profileHelp')}
        {!admin && <> {t('mcp.tokenAlternative')} <Link to="/profile/mcp">{t('mcp.assistants')}</Link></>}</p>
      <TokenManager key={path} issuePath={admin?undefined:path} listPath={path} revokePath={path} allOwners={admin}
        systemScope={!!user?.sysadmin}
        directoryScope={actions.includes('permission-directory.users.admin') || actions.includes('permission-directory.product.admin')}
        emptyHint={admin?'integrations.emptyAllTokensHelp':'integrations.emptyTokensHelp'}/>
    </> : <Notice error="FORBIDDEN"/>}
  </>;
}
