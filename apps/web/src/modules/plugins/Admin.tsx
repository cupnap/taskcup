import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { pluginKeySchema, pluginRemoveSchema, pluginRollbackSchema, pluginToggleSchema, type PluginWorkflowUsage } from '@taskcup/shared';
import { get, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Loading, Notice, Title } from '../../ui/components';
import { codeOf, usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog } from '../issues/common';
import { AdminPageLinks } from './AdminPages';
import { adminPath, pluginDescription, type Installation, type Operation } from './admin-api';
import { Install, ScopeSummary } from './Install';
import { AppRequests } from './Requests';
import { UpdateSettings } from './UpdateSettings';
import { DeclaredExtensions } from './DeclaredExtensions';
import { RuntimeJournal } from './RuntimeJournal';
import { ArchiveLimitsButton } from './ArchiveLimits';
import { StorageQuotaButton } from './StorageQuotas';
import { WebTriggersButton } from './WebTriggers';

export function Plugins() {
  const {user}=useSession();
  return user?.actions?.includes('plugins.configure') ? <Catalog siteAdmin={user.actions.includes('plugins.manage')}/> : <Notice error="FORBIDDEN"/>;
}

function Catalog({siteAdmin}:{siteAdmin:boolean}) {
  const {t,date,locale}=useText();
  const [params,setParams]=useSearchParams();
  const focused=pluginKeySchema.safeParse(params.get('plugin'));
  const catalogPath=adminPath+(focused.success?'?key='+encodeURIComponent(focused.data):'');
  const currentTab=params.get('tab');
  const tab=currentTab==='journal'||(siteAdmin && currentTab==='requests')?currentTab:'catalog';
  const [editor,setEditor]=useState<Installation|'new'>();
  const [removing,setRemoving]=useState<Installation>();
  const [rollback,setRollback]=useState<Installation>();
  const [updates,setUpdates]=useState<Installation>();
  const [runtime,setRuntime]=useState<Installation>();
  const [operation,setOperation]=useState<Operation>();
  const [pollError,setPollError]=useState<string>();
  const [revision,refresh]=useState(0);
  const list=usePages<Installation>(tab==='catalog'?catalogPath:null,revision);
  const journal=usePages<Operation>(adminPath+'/operations',revision);
  const task=useTask();
  const pending=operation?.status==='pending' ? operation.id : undefined;
  useEffect(()=>{
    if (params.get('install')!=='1' || pending) return;
    setEditor('new');
    setParams(next=>{next.delete('install');next.delete('tab');return next;},{replace:true});
  },[params,pending,setParams]);
  useOperationPolling(pending,setOperation,setPollError,refresh);
  function accepted(job:Operation) {
    setOperation(job);
    setPollError(undefined);
    setRemoving(undefined);
    setRollback(undefined);
    setEditor(undefined);
    refresh(value=>value+1);
    window.dispatchEvent(new Event('taskcup:plugins-changed'));
  }
  const tabs=siteAdmin?(['catalog','journal','requests'] as const):(['catalog','journal'] as const);
  const shown=tab==='catalog'?list:journal;
  const latestFailure=journal.items[0]?.status==='failed' ? journal.items[0] : undefined;
  return <section className="plugin-admin">
    <Title title={t('plugins.title')}>
      {!editor && siteAdmin && <ArchiveLimitsButton/>}
      {!editor && <button className="btn primary" data-testid="plugin-install" disabled={!!pending}
        onClick={()=>{setRemoving(undefined);setEditor('new');}}><Icon name="plus"/>{t('plugins.install')}</button>}
    </Title>
    {editor ? <Install current={editor==='new'?undefined:editor} siteAdmin={siteAdmin} cancel={()=>setEditor(undefined)} accepted={accepted}/> : <>
      <div className="plugin-views" aria-label={t('plugins.title')}>
        {tabs.map(item=><button type="button" key={item} aria-pressed={tab===item}
          onClick={()=>{
            setParams(next=>{
              if (item==='catalog') next.delete('tab');
              else next.set('tab',item);
              return next;
            },{replace:true});
            setRemoving(undefined);
          }}>{t(`plugins.${item}`)}</button>)}
        <button className="text-btn" type="button" onClick={()=>refresh(v=>v+1)}>{t('plugins.refresh')}</button>
      </div>
      {tab==='requests' && <AppRequests review revision={revision}/>}
      {tab!=='requests' && <>
      {focused.success && <Link to={adminPath}>{t('plugins.all')}</Link>}
      <Notice error={task.error??pollError??(operation?.status==='failed' ? operation.errorCode??'UNKNOWN' : undefined)}/>
      {tab==='catalog' && !operation && latestFailure && (!focused.success || focused.data===latestFailure.key) &&
        <div className="plugin-latest-failure"><strong>{latestFailure.key}</strong><Notice error={latestFailure.errorCode??'UNKNOWN'}/></div>}
      {operation?.status==='pending' && <p role="status" className="muted">{t('plugins.running',{key:operation.key})}</p>}
      <Notice error={shown.error}/>
      {!shown.loaded && !shown.error && <Loading/>}
      {shown.loaded && !shown.items.length && <div className="plugin-empty"><Icon name={tab==='catalog'?'layers':'audit'}/>
        <strong>{t(tab==='catalog'?'plugins.empty':'plugins.noOperations')}</strong>
        {tab==='catalog' && <p>{t('plugins.emptyHelp')}</p>}
      </div>}
      {tab==='catalog' && <div className="plugin-list">{list.items.map(item=>{
        const m=item.manifest;
        return <article data-testid={'plugin-row-'+item.key} key={item.id} className="plugin-row">
          <div className="plugin-row-main">
            <div className="plugin-mark"><Icon name={m.kind==='static'?'layers':'globe'}/></div>
            <div className="plugin-identity">
              <h2>{m.name}</h2><div className="plugin-meta">
                <code dir="ltr">{m.key}</code><span>{m.version}</span><span>{t(`plugins.${m.kind}`)}</span>
                {item.environment && item.environment!=='production' &&
                  <Badge variant="neutral" text={t(`plugins.environment.${item.environment}`)}/>}
              </div>
              {m.description && <p>{pluginDescription(m,locale)}</p>}
              <ScopeSummary projects={item.projects}/>
            </div>
            <Badge variant={item.enabled?'live':'neutral'} text={t(item.enabled&&!item.errorCode?'webhooks.active':'webhooks.disabled')}/>
          </div>
          <Notice error={item.errorCode??undefined}/>
          <div className="button-row">
            <button className="btn" data-testid="plugin-update" disabled={task.busy||!!pending} onClick={()=>setEditor(item)}>{t('plugins.update')}</button>
            {item.previousManifest && <button className="btn" data-testid="plugin-rollback" disabled={task.busy||!!pending}
              onClick={()=>{task.clear();setRollback(item);}}>{t('plugins.rollback')}</button>}
            {siteAdmin && <button className="btn" type="button" disabled={!!pending}
              onClick={()=>setUpdates(item)}>{t('plugins.autoUpdates')}</button>}
            {siteAdmin && <StorageQuotaButton installation={item} disabled={!!pending}/>}
            <WebTriggersButton installation={item}/>
            {m.kind==='remote' && (m.triggers || m.process) && <button className="btn" type="button"
              onClick={()=>setRuntime(item)}>{t('plugins.runs')}</button>}
            <button className="btn" data-testid="plugin-toggle" disabled={task.busy||!!pending||(!item.enabled && !!item.errorCode)}
              onClick={()=>void task.run(async()=>accepted(await send<Operation>(adminPath+'/'+item.key,'PATCH',pluginToggleSchema,
                {enabled:!item.enabled,expectedVersion:m.version})))}>
              {t(item.enabled?'integrations.disable':'integrations.enable')}</button>
            <button className="text-btn danger plugin-remove" data-testid="plugin-remove" disabled={task.busy||!!pending}
              onClick={()=>setRemoving(item)}>{t('plugins.remove')}</button>
          </div>
          {removing?.id===item.id && <div className="plugin-confirm" role="group" aria-label={t('plugins.remove')}>
            <p>{t('plugins.removePrompt',{name:m.name})}</p>
            <WorkflowUsage pluginKey={item.key}/>
            <div className="button-row">
              <button className="btn danger" data-testid="plugin-confirm-remove" disabled={task.busy}
                onClick={()=>void task.run(async()=>accepted(await send<Operation>(adminPath+'/'+item.key,'DELETE',pluginRemoveSchema,
                  {confirm:true,expectedVersion:m.version})))}>
                {t('plugins.remove')}</button>
              <button className="btn" disabled={task.busy} onClick={()=>setRemoving(undefined)}>{t('workspace.cancel')}</button>
            </div>
          </div>}
        </article>;
      })}</div>}
      {tab==='journal' && <div className="plugin-list">{journal.items.map(job=><article className="plugin-log" key={job.id}>
        <div><strong>{t(`plugins.${job.event}`)}</strong><code dir="ltr">{job.key}</code></div>
        <time dateTime={job.createdAt}>{date(job.createdAt)}</time>
        <Badge variant={job.status==='done'?'live':'neutral'} text={t(`plugins.${job.status}`)}/>
        {job.errorCode && <Notice error={job.errorCode}/>}
      </article>)}</div>}
      {shown.hasMore && <button className="btn more" disabled={shown.busy} onClick={shown.more}>{t('workspace.more')}</button>}
      </>}
    </>}
    {rollback?.previousManifest && <RollbackDialog installation={rollback} previous={rollback.previousManifest} task={task} close={()=>setRollback(undefined)} accepted={accepted}/>}
    {updates && <UpdateSettings installation={updates} close={()=>setUpdates(undefined)}/>}
    {runtime && <RuntimeJournal plugin={runtime} close={()=>setRuntime(undefined)}/>}
    <AdminPageLinks/>
  </section>;
}

// Follows a pending operation until it finishes, then refreshes the catalog and the other plugin views.
function useOperationPolling(pending:string|undefined,setOperation:(job:Operation)=>void,setPollError:(code:string|undefined)=>void,
  refresh:(update:(value:number)=>number)=>void) {
  useEffect(()=>{
    if (!pending) return;
    let closed=false;
    let timer:ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result=await get<Operation>(adminPath+'/operations/'+pending);
        if (closed) return;
        setPollError(undefined);
        setOperation(result);
        if (result.status!=='pending') {
          refresh(value=>value+1);
          window.dispatchEvent(new Event('taskcup:plugins-changed'));
          return;
        }
      } catch (error) {
        if (closed) return;
        setPollError(codeOf(error));
      }
      timer=setTimeout(()=>void poll(),1500);
    }
    void poll();
    return ()=>{closed=true; clearTimeout(timer);};
  },[pending]);
}

function RollbackDialog({installation, previous, task, close, accepted}:
  {installation:Installation;previous:NonNullable<Installation['previousManifest']>;task:ReturnType<typeof useTask>;close:()=>void;accepted:(job:Operation)=>void}) {
  const {t,locale}=useText();
  return <IssueDialog title={t('plugins.rollback')} close={()=>{if (!task.busy) close();}}>
    <div className="stack plugin-rollback-dialog">
      <p>{t('plugins.rollbackPrompt',{name:installation.manifest.name,version:previous.version})}</p>
      <ScopeSummary projects={installation.projects}/>
      <dl className="plugin-grants">
        <dt>{t('plugins.requested')}</dt><dd>{previous.scopes.length ? <ul>
          {previous.scopes.map(scope=><li key={scope}><strong>{t(`integrations.${scope}`)}</strong>
            <small>{t(`plugins.scopeHelp.${scope}`)}</small></li>)}</ul>:t('plugins.none')}</dd>
        <dt>{t('plugins.modules')}</dt><dd>{previous.modules.length ? <ul>
          {previous.modules.map(module=><li key={module.key}>{module.title[locale]}</li>)}</ul>:t('plugins.none')}</dd>
        <DeclaredExtensions manifest={previous}/>
      </dl>
      <Notice error={task.error}/>
      <div className="button-row">
        <button type="button" className="btn primary" data-testid="plugin-confirm-rollback" disabled={task.busy}
          onClick={()=>void task.run(async()=>accepted(await send<Operation>(adminPath+'/'+installation.key+'/rollback','POST',
            pluginRollbackSchema,{expectedVersion:installation.manifest.version,consent:true})))}>{t('plugins.confirmRollback')}</button>
        <button type="button" className="btn" disabled={task.busy} data-initial-focus
          onClick={close}>{t('workspace.cancel')}</button>
      </div>
    </div>
  </IssueDialog>;
}

function WorkflowUsage({pluginKey}:{pluginKey:string}) {
  const {t}=useText();
  const usage=usePages<PluginWorkflowUsage>(adminPath+'/'+pluginKey+'/workflow-usage');
  return <>
    <Notice error={usage.error}/>
    {!usage.loaded && !usage.error && <Loading/>}
    {!!usage.items.length && <>
      <strong>{t('plugins.workflowUsage')}</strong>
      <ul>{usage.items.map(item=><li key={item.id}>
        {t('plugins.workflowUseItem',{scheme:item.schemeName,workflow:item.workflowName})}
        {item.draft && <Badge variant="neutral" text={t('plugins.workflowDraft')}/>}
      </li>)}</ul>
      {usage.hasMore && <button type="button" className="btn" disabled={usage.busy} onClick={usage.more}>{t('workspace.more')}</button>}
    </>}
  </>;
}
