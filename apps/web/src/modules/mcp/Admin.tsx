import {useRef,useState} from 'react';
import {mcpGroupSchema,mcpSettingsSchema,type McpSettings} from '@taskcup/shared';
import {get,send} from '../../client';
import {Connection} from './Connection';
import {ToolCatalog} from './ToolCatalog';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Loading,Notice,Title} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';

type Settings=McpSettings & {serverUrl:string};
const path='/admin/mcp';

export function McpAdmin(){
  const {t}=useText();
  const {user}=useSession();
  const allowed=user?.actions?.includes('mcp.manage');
  const resource=useResource<Settings>(allowed?path:null);
  return <><Title title={t('mcp.title')}/>
    {!allowed?<Notice error="FORBIDDEN"/>:resource.error?<Notice error={resource.error}/>:resource.data?
      <SettingsForm initial={resource.data}/>:<Loading/>}
  </>;
}

function SettingsForm({initial}:{initial:Settings}){
  const {t}=useText();
  const task=useTask();
  const [saved,setSaved]=useState(initial);
  const [groups,setGroups]=useState(initial.groups);
  const [tokens,setTokens]=useState(initial.allowApiTokens);
  const [domains,setDomains]=useState(initial.allowedDomains.join('\n'));
  const [origins,setOrigins]=useState(initial.registrationOrigins.join('\n'));
  const [invalid,setInvalid]=useState<'allowedDomains'|'registrationOrigins'>();
  const originInput=useRef<HTMLTextAreaElement>(null);
  const domainInput=useRef<HTMLTextAreaElement>(null);
  const firstGroup=useRef<HTMLInputElement>(null);
  const changed=origins!==saved.registrationOrigins.join('\n')||domains!==saved.allowedDomains.join('\n')||tokens!==saved.allowApiTokens||
    mcpGroupSchema.options.some(group=>groups.includes(group)!==saved.groups.includes(group));

  function reset(settings:Settings){
    setSaved(settings);
    setGroups(settings.groups);
    setTokens(settings.allowApiTokens);
    setDomains(settings.allowedDomains.join('\n'));
    setOrigins(settings.registrationOrigins.join('\n'));
    setInvalid(undefined);
  }

  return <form className="mcp-form" onSubmit={event=>{
    event.preventDefault();
    const allowedDomains=domains.split('\n').map(value=>value.trim()).filter(Boolean);
    const registrationOrigins=origins.split('\n').map(value=>value.trim()).filter(Boolean);
    const input=mcpSettingsSchema.safeParse({version:saved.version,groups,allowApiTokens:tokens,allowedDomains,registrationOrigins});
    if (!input.success){
      const field=input.error.issues.some(issue=>issue.path[0]==='registrationOrigins')?'registrationOrigins':'allowedDomains';
      setInvalid(field);
      (field==='registrationOrigins'?originInput:domainInput).current?.focus();
      return;
    }
    void task.run(async()=>reset(await send<Settings>(path,'PUT',mcpSettingsSchema,input.data)),'workspace.saved');
  }}>
    <Connection url={saved.serverUrl}/>
    <fieldset className="panel mcp-panel" disabled={task.busy} aria-labelledby="mcp-groups">
      <h2 id="mcp-groups">{t('mcp.groups')}</h2>
      <p className="muted">{t('mcp.groupHint')}</p>
      <div className="mcp-groups">{mcpGroupSchema.options.map((group,index)=>
        <label key={group} className="mcp-choice">
          <input type="checkbox" ref={index===0?firstGroup:undefined} checked={groups.includes(group)}
            aria-labelledby={'mcp-label-'+group} aria-describedby={'mcp-hint-'+group}
            onChange={event=>{task.clear();setGroups(event.currentTarget.checked?[...groups,group]:groups.filter(item=>item!==group));}}/>
          <span><strong id={'mcp-label-'+group}>{t(`mcp.${group}`)}</strong>
            <small id={'mcp-hint-'+group}>{t(`mcp.hint.${group}`)}</small></span>
        </label>
      )}</div>
      <ToolCatalog/>
    </fieldset>
    <fieldset className="panel mcp-panel" disabled={task.busy} aria-labelledby="mcp-clients">
      <h2 id="mcp-clients">{t('mcp.clients')}</h2>
      <div className="field">
        <label htmlFor="mcp-registration-origins">{t('mcp.origins')}</label>
        <textarea id="mcp-registration-origins" ref={originInput} rows={4} value={origins}
          aria-invalid={invalid==='registrationOrigins'||undefined}
          aria-describedby={'mcp-origins-hint'+(invalid==='registrationOrigins'?' mcp-origins-error':'')}
          spellCheck={false} autoCapitalize="none"
          onChange={event=>{task.clear();setInvalid(undefined);setOrigins(event.currentTarget.value);}}/>
        <small id="mcp-origins-hint">{t('mcp.originsHint')}</small>
        {invalid==='registrationOrigins'&&<p id="mcp-origins-error" className="notice error" role="alert">{t('mcp.invalidOrigins')}</p>}
      </div>
      <div className="field">
        <label htmlFor="mcp-domains">{t('mcp.domains')}</label>
        <textarea id="mcp-domains" aria-invalid={invalid==='allowedDomains'||undefined} aria-describedby={'mcp-domain-hint'+(invalid==='allowedDomains'?' mcp-domain-error':'')}
          ref={domainInput} rows={3} value={domains} placeholder={t('mcp.domainExample')} spellCheck={false} autoCapitalize="none"
          onChange={event=>{task.clear();setInvalid(undefined);setDomains(event.currentTarget.value);}}/>
        <small id="mcp-domain-hint">{t('mcp.domainHint')}</small>
        {invalid==='allowedDomains'&&<p id="mcp-domain-error" className="notice error" role="alert">{t('mcp.invalidDomains')}</p>}
      </div>
      <p className="muted">{t('mcp.domainPolicy')}</p>
      <label className="mcp-choice mcp-tokens"><input type="checkbox" checked={tokens}
        aria-labelledby="mcp-token-label" aria-describedby="mcp-token-hint" onChange={event=>{task.clear();setTokens(event.currentTarget.checked);}}/>
        <span><strong id="mcp-token-label">{t('mcp.tokens')}</strong><small id="mcp-token-hint">{t('mcp.tokenHint')}</small></span></label>
    </fieldset>
    <div className="mcp-actions"><Notice {...task}/>
      {task.error==='CONFLICT'&&<button className="btn" type="button" disabled={task.busy}
        onClick={()=>void task.run(async()=>{
          reset(await get<Settings>(path));
          requestAnimationFrame(()=>firstGroup.current?.focus());
        })}>{t('mcp.reload')}</button>}
      <button type="submit" className="btn primary" disabled={task.busy||!changed}>{t('workspace.save')}</button>
    </div>
  </form>;
}
