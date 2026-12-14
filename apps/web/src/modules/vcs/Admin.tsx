import { useState } from 'react';
import {
  vcsCiHistoryProviders, vcsConnectionCreateSchema, vcsConnectionUpdateSchema, vcsDefaultUrls, vcsProjectMappingSchema, vcsProviderSchema,
  type Project, type VcsConnection, type VcsDeliverySummary, type VcsJobKind, type VcsProvider, type VcsRepositorySummary,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { Copy } from './Clipboard';

const basePath = '/vcs/connections';
const connectionPolling = {
  interval:1500,
  until:(connection:VcsConnection|undefined) =>
    !connection?.jobs.some(job=>['queued','running','retrying'].includes(job.status)),
};
const providerDocs:Readonly<Record<VcsProvider,string>> = {
  gitlab:'https://docs.gitlab.com/user/project/integrations/webhooks/',
  bitbucket:'https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/',
  github:'https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks',
  gitea:'https://docs.gitea.com/usage/repository/webhooks/',
  'bitbucket-dc':'https://confluence.atlassian.com/bitbucketserver/manage-webhooks-938025878.html',
};

function ConnectionForm({connection,cancel,saved}: {
  connection?:VcsConnection;cancel:()=>void;saved:(connection:VcsConnection)=>void;
}) {
  const {t} = useText();
  const task = useTask();
  const [provider,setProvider] = useState<VcsProvider>(connection?.provider ?? 'gitlab');
  const [baseUrl,setBaseUrl] = useState(connection?.baseUrl ?? vcsDefaultUrls[provider]);
  const [secret,setSecret] = useState('');
  const [showSecret,setShowSecret] = useState(false);
  const [smart,setSmart] = useState(connection?.smartCommits ?? false);
  const smartAvailable = provider!=='gitea' && provider!=='bitbucket-dc';
  const historyAvailable = vcsCiHistoryProviders.includes(provider);
  const urlHint = provider==='github' ? 'vcs.githubUrlHint' :
    ['gitlab','gitea','bitbucket-dc'].includes(provider) ? 'vcs.selfHostedUrlHint' : undefined;
  return <form className="panel vcs-connection-form" onSubmit={event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const linkEntry = data.get('publicUrl');
    const publicUrl = typeof linkEntry==='string' ? linkEntry.trim() || null : null;
    const ciHistoryDays = Number(data.get('ciHistoryDays') ?? 0);
    const expectedCiHistoryDays = connection?.ciHistoryDays ?? 0;
    const fields = {name:data.get('name'),smartCommits:smartAvailable && smart,
      ...(publicUrl!==(connection?.publicUrlOverride ?? null) && {publicUrl}),
    };
    const tokenEntry = data.get('apiToken');
    const apiToken = typeof tokenEntry==='string' ? tokenEntry : '';
    void task.run(async()=>{
      const value = connection
        ? await send<VcsConnection>(basePath+'/'+connection.id,'PATCH',vcsConnectionUpdateSchema,{
          ...fields,...(apiToken && {apiToken}),...(secret && {webhookSecret:secret}),
          ...(historyAvailable && ciHistoryDays!==expectedCiHistoryDays && {ciHistoryDays,expectedCiHistoryDays}),
        })
        : await send<VcsConnection>(basePath,'POST',vcsConnectionCreateSchema,{
          ...fields,provider,baseUrl,...(apiToken && {apiToken}),webhookSecret:secret,
          ...(historyAvailable && {ciHistoryDays}),
        });
      saved(value);
    });
  }}>
    <h2>{t(connection?'vcs.edit':'vcs.add')}</h2>
    <div className="vcs-form-grid">
      <Input label={t('vcs.name')} name="name" defaultValue={connection?.name} required maxLength={120} autoFocus/>
      <Field label={t('vcs.provider')}>
        <select value={provider} disabled={!!connection} onChange={event=>{
          const next = vcsProviderSchema.parse(event.target.value);
          if (baseUrl===vcsDefaultUrls[provider]) setBaseUrl(vcsDefaultUrls[next]);
          setProvider(next);
        }}>
          {vcsProviderSchema.options.map(value=><option value={value} key={value}>{t(`vcs.provider.${value}`)}</option>)}
        </select>
      </Field>
    </div>
    <Input label={t('vcs.baseUrl')} name="baseUrl" type="url" value={baseUrl} readOnly={!!connection}
      onChange={event=>setBaseUrl(event.target.value)} required maxLength={2048} spellCheck={false}
      hint={urlHint}/>
    <Input label={t('vcs.publicUrl')} name="publicUrl" type="url" defaultValue={connection?.publicUrlOverride ?? ''}
      placeholder={connection?.publicUrl ?? baseUrl} hint={provider==='gitlab'?'vcs.publicUrlHint':undefined}
      maxLength={2048} spellCheck={false}/>
    <Input label={t('vcs.apiToken')} name="apiToken" type="password" autoComplete="new-password"
      hint={provider==='bitbucket'?'vcs.bitbucketTokenHint':connection?'vcs.unchanged':'vcs.tokenHint'}
      maxLength={4096}/>
    {historyAvailable && <Input label={t('vcs.ciHistoryDays')} name="ciHistoryDays" type="number"
      key={provider} min={0} max={365} step={1} required defaultValue={connection?.ciHistoryDays ?? 0}
      hint={provider==='github'?'vcs.ciHistoryGitHub':'vcs.ciHistoryBuilds'}/>}
    <Input label={t('vcs.webhookSecret')} name="webhookSecret" dir="ltr" type={showSecret?'text':'password'}
      autoComplete="new-password" value={secret} onChange={event=>setSecret(event.target.value)}
      hint={connection?'vcs.unchanged':'vcs.secretHint'} required={!connection} maxLength={4096} spellCheck={false}/>
    <div className="button-row vcs-secret-actions">
      <button type="button" className="btn vcs-compact-button" onClick={()=>{
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        setSecret(Array.from(bytes,value=>value.toString(16).padStart(2,'0')).join(''));
        setShowSecret(true);
      }}>{t('vcs.generate')}</button>
      {secret && <>
        <button type="button" className="text-btn" onClick={()=>setShowSecret(value=>!value)}>{t(showSecret?'vcs.hide':'vcs.show')}</button>
        <Copy value={secret}/>
      </>}
    </div>
    {smartAvailable && <div className="vcs-smart-setting">
      <label><input type="checkbox" name="smartCommits" checked={smart} onChange={event=>setSmart(event.target.checked)}/>
        {t('vcs.smartCommits')}
      </label>
      {smart && <small>{t(provider==='gitlab'?'vcs.smartGitLab':'vcs.smartOther')}</small>}
    </div>}
    <Notice error={task.error}/>
    <div className="button-row">
      <button className="btn primary" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

function Jobs({connection,refresh}: {connection:VcsConnection;refresh:()=>void}) {
  const {t,date,errorText} = useText();
  const task = useTask();
  const path = basePath+'/'+connection.id;
  function queue(kind:VcsJobKind) {
    void task.run(async()=>{
      await command(path+'/'+kind);
      refresh();
    });
  }
  return <section className="panel vcs-settings-panel">
    <div className="button-row">
      <button type="button" className="btn" disabled={task.busy} onClick={()=>queue('check')}>{t('vcs.check')}</button>
      <button type="button" className="btn" disabled={task.busy} onClick={()=>queue('sync')}>{t('vcs.sync')}</button>
    </div>
    <dl className="vcs-status-grid" aria-live="polite">
      {(['check','sync'] as const).map(kind=>{
        const job = connection.jobs.find(candidate=>candidate.kind===kind);
        return <div key={kind}>
          <dt>{t(kind==='check'?'vcs.checkStatus':'vcs.syncStatus')}</dt>
          <dd>{job ? <>
            <Badge text={t(`vcs.status.${job.status}`)} variant={job.status==='completed'?'live':'neutral'}/>
            <time dateTime={job.updatedAt}>{date(job.updatedAt)}</time>
            {job.error && <p className="vcs-error-text">{errorText(job.error)}</p>}
          </> : <small>{t('vcs.neverRun')}</small>}</dd>
        </div>;
      })}
    </dl>
    <Notice error={task.error}/>
  </section>;
}

function Webhook({connection}: {connection:VcsConnection}) {
  const {t} = useText();
  const url = new URL(connection.webhookPath,window.location.origin).href;
  return <section className="panel vcs-settings-panel">
    <div className="vcs-panel-heading">
      <h3>{t('vcs.webhook')}</h3>
      <Badge variant={connection.webhookSecretConfigured?'live':'neutral'}
        text={t(connection.webhookSecretConfigured?'vcs.configured':'vcs.unconfigured')}/>
    </div>
    <div className="vcs-webhook-url">
      <Field label={t('vcs.webhookUrl')}>
        <textarea dir="ltr" rows={2} readOnly value={url} spellCheck={false} onFocus={event=>event.target.select()}/>
      </Field>
      <Copy value={url}/>
    </div>
    <details className="vcs-webhook-details">
      <summary>{t('vcs.setup')}</summary>
      <p>{t(`vcs.setup.${connection.provider}`)}</p>
      <a href={providerDocs[connection.provider]} target="_blank" rel="noreferrer">{t('vcs.providerDocs')}</a>
    </details>
  </section>;
}

function ProjectMapping({repository,path,saved}: {
  repository:VcsRepositorySummary;path:string;saved:(updated:VcsRepositorySummary)=>void;
}) {
  const {t} = useText();
  const projects = usePages<Project>('/projects/settings');
  const [selected,setSelected] = useState(new Set(repository.projectIds));
  const task = useTask();
  return <form className="vcs-project-mapping" onSubmit={event=>{
    event.preventDefault();
    void task.run(async()=>{
      const updated = await send<VcsRepositorySummary>(
        path+'/repositories/'+repository.id+'/projects','PUT',vcsProjectMappingSchema,{projectIds:[...selected]},
      );
      setSelected(new Set(updated.projectIds));
      saved(updated);
    },'vcs.saved');
  }}>
    <fieldset>
      <legend>{t('vcs.projectMappings')}</legend>
      <p>{t('vcs.projectsHint')}</p>
      {!projects.loaded && !projects.error && <Loading/>}
      {projects.loaded && !projects.items.length && <p>{t('vcs.noProjects')}</p>}
      <Notice error={projects.error}/>
      <div className="vcs-project-grid">
        {projects.items.map(project=><label key={project.id}>
          <input type="checkbox" checked={selected.has(project.id)} onChange={event=>{
            const next = new Set(selected);
            if (event.target.checked) next.add(project.id);
            else next.delete(project.id);
            setSelected(next);
          }}/>
          <span>{t('vcs.projectChoice',{key:project.key,name:project.name})}</span>
        </label>)}
      </div>
      {projects.hasMore && <button className="text-btn" type="button" disabled={projects.busy} onClick={projects.more}>{t('vcs.moreProjects')}</button>}
    </fieldset>
    <Notice {...task}/>
    <button className="btn primary" type="submit" disabled={task.busy || !projects.loaded}>{t('vcs.saveProjects')}</button>
  </form>;
}

function RepositoryList({path,version}: {path:string;version:number}) {
  const {t,number} = useText();
  const [open,setOpen] = useState<string>();
  const [changes,setChanges] = useState<{version:number;repositories:Map<string,VcsRepositorySummary>}>();
  const updated = changes?.version===version ? changes.repositories : undefined;
  function saved(repository:VcsRepositorySummary) {
    setChanges({version,repositories:new Map(updated).set(repository.id,repository)});
  }
  // This refresh also runs when a polled sync updates the repository list.
  const repositories = usePages<VcsRepositorySummary>(path+'/repositories',version,{backgroundFirstPage:true});
  return <section className="panel vcs-settings-panel">
    <h3>{t('vcs.repos')}</h3>
    {!repositories.loaded && !repositories.error && <Loading/>}
    <Notice error={repositories.error}/>
    {repositories.loaded && !repositories.items.length && <p className="vcs-empty">{t('vcs.noRepositories')}</p>}
    <ul className="vcs-repositories">
      {repositories.items.map(item=>updated?.get(item.id) ?? item).map(repository=><li key={repository.id}>
        <div className="vcs-repository-heading">
          <button className="vcs-repository-toggle" type="button" aria-expanded={open===repository.id} onClick={()=>
            setOpen(value=>value===repository.id?undefined:repository.id)
          }>
            <Icon name="chevron"/>
            <span><strong>{repository.path}</strong>
              <small>{repository.projectIds.length?t('vcs.projectsSelected',{count:number(repository.projectIds.length)}):t('vcs.noProjectMappings')}</small></span>
          </button>
          {repository.url && <a href={repository.url} className="icon-btn" target="_blank" rel="noreferrer"
            aria-label={repository.path}><Icon name="arrow"/></a>}
        </div>
        {open===repository.id && <ProjectMapping repository={repository} path={path} saved={saved}/>}
      </li>)}
    </ul>
    {repositories.hasMore && <button className="text-btn" type="button" disabled={repositories.busy} onClick={repositories.more}>{t('workspace.more')}</button>}
  </section>;
}

function EventJournal({path}: {path:string}) {
  const {t,date,errorText} = useText();
  const [version,refresh] = useState(0);
  const events = usePages<VcsDeliverySummary>(path+'/events',version);
  return <section className="panel vcs-settings-panel">
    <div className="vcs-panel-heading">
      <h3>{t('vcs.events')}</h3>
      <button type="button" className="text-btn" onClick={()=>refresh(value=>value+1)}>{t('vcs.refresh')}</button>
    </div>
    <Notice error={events.error}/>
    {!events.loaded && !events.error && <Loading/>}
    {events.loaded && !events.items.length && <p className="vcs-empty">{t('vcs.noEvents')}</p>}
    <ul className="vcs-events">
      {events.items.map(event=><li key={event.id}>
        <div><time dateTime={event.receivedAt}>{date(event.receivedAt)}</time><code dir="ltr">{event.deliveryKey}</code></div>
        <Badge text={t(`vcs.status.${event.status}`)} variant={event.status==='processed'?'live':'neutral'}/>
        {event.error && <p className="vcs-error-text">{errorText(event.error)}</p>}
      </li>)}
    </ul>
    {events.hasMore && <button type="button" className="text-btn" onClick={events.more} disabled={events.busy}>{t('workspace.more')}</button>}
  </section>;
}

function ConnectionDetail({id,changed,removed}: {id:string;changed:()=>void;removed:()=>void}) {
  const {t} = useText();
  const [editing,setEditing] = useState(false);
  const task = useTask();
  const path = basePath+'/'+id;
  const {data:connection,error,refresh} = useResource<VcsConnection>(path, connectionPolling);
  if (error) return <Notice error={error}/>;
  if (!connection) return <Loading/>;
  const sync = connection.jobs.find(job=>job.kind==='sync');
  const repositoriesVersion = sync ? Date.parse(sync.updatedAt) : 0;
  return <div className="vcs-connection-detail">
    <div className="vcs-panel-heading vcs-detail-heading">
      <div><h2>{connection.name}</h2><small>{t('vcs.connectionLine',{provider:t(`vcs.provider.${connection.provider}`),url:connection.baseUrl})}</small></div>
      {!editing && <button type="button" className="btn" onClick={()=>setEditing(true)}>{t('vcs.edit')}</button>}
    </div>
    {editing && <ConnectionForm connection={connection} cancel={()=>setEditing(false)} saved={()=>{
      setEditing(false);
      refresh();
      changed();
    }}/>}
    <Jobs connection={connection} refresh={refresh}/>
    <Webhook connection={connection}/>
    <RepositoryList path={path} version={repositoriesVersion}/>
    <EventJournal path={path}/>
    <Notice error={task.error}/>
    <button type="button" className="text-btn vcs-delete" disabled={task.busy} onClick={()=>{
      if (!window.confirm(t('vcs.confirmRemove',{name:connection.name}))) return;
      void task.run(async()=>{await command(path,'DELETE');removed();});
    }}>{t('vcs.remove')}</button>
  </div>;
}

export function GitAdministration() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('vcs.manage');
  const [selected,setSelected] = useState<string>();
  const [creating,setCreating] = useState(false);
  const [version,setVersion] = useState(0);
  const connections = usePages<VcsConnection>(allowed?basePath:null,version);
  const refresh = () => setVersion(value=>value+1);
  const id = selected ?? connections.items[0]?.id;
  return <div className="vcs-admin">
    <Title title={t('vcs.admin')}>
      {allowed && !creating && <button type="button" className="btn primary" onClick={()=>setCreating(true)}>
        <Icon name="plus"/>{t('vcs.add')}
      </button>}
    </Title>
    {allowed ? <>
      {creating && <ConnectionForm cancel={()=>setCreating(false)} saved={connection=>{
        setSelected(connection.id);
        setCreating(false);
        refresh();
      }}/>}
      <Notice error={connections.error}/>
      {!connections.loaded && !connections.error && !id && <Loading/>}
      {connections.loaded && !id && <p className="panel vcs-empty">{t('vcs.noConnections')}</p>}
      {id && <div className="vcs-admin-layout">
        <nav className="panel vcs-connection-list" aria-label={t('vcs.connections')}>
          <h2>{t('vcs.connections')}</h2>
          {connections.items.map(connection=><button key={connection.id} type="button" className="vcs-connection-choice"
            aria-pressed={id===connection.id} onClick={()=>setSelected(connection.id)}>
            <Icon name="link"/><span><strong>{connection.name}</strong><small>{t(`vcs.provider.${connection.provider}`)}</small></span>
          </button>)}
          {connections.hasMore && <button className="text-btn" type="button" disabled={connections.busy} onClick={connections.more}>{t('workspace.more')}</button>}
        </nav>
        <ConnectionDetail key={id} id={id} changed={refresh} removed={()=>{setSelected(undefined);refresh();}}/>
      </div>}
    </> : <Notice error="FORBIDDEN"/>}
  </div>;
}
