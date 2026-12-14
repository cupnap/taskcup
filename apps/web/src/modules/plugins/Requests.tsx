import { useState } from 'react';
import { Link } from 'react-router-dom';
import { pluginRequestDecisionSchema, pluginRequestInputSchema, type PluginRequest, type PluginRequestAdminEntry } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog } from '../issues/common';
import { GlobalPageLinks } from '../plugin-host/PluginSlots';

const userPath='/plugins/requests';
const adminPath='/admin/plugins/requests';
type App={key:string;name:string;version:string;description:string};

export function AppsDirectory() {
  const {t}=useText();
  const canRequest=useSession().user?.actions?.includes('plugins.request.create');
  const [adding,setAdding]=useState(false);
  const [revision,refresh]=useState(0);
  const list=usePages<App>('/plugins/catalog');
  return <section className="plugin-admin">
    <Title title={t('plugins.apps')}>
      {canRequest && <button type="button" className="btn primary" onClick={()=>setAdding(true)}>
        <Icon name="plus"/>{t('plugins.requestApp')}
      </button>}
    </Title>
    <GlobalPageLinks/>
    <h2>{t('plugins.catalog')}</h2>
    <Notice error={list.error}/>
    {!list.loaded && !list.error && <Loading/>}
    {list.loaded && !list.items.length && <div className="plugin-empty">
      <Icon name="layers"/><strong>{t('plugins.empty')}</strong>
      {canRequest && <p>{t('plugins.requestHelp')}</p>}
    </div>}
    <div className="plugin-list">{list.items.map(app=><article key={app.key} className="plugin-row plugin-identity">
      <h3>{app.name}</h3><div className="plugin-meta"><code dir="ltr">{app.key}</code><span>{app.version}</span></div>
      {app.description && <p>{app.description}</p>}
    </article>)}</div>
    {list.hasMore && <button type="button" className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    {canRequest && <>
      <h2>{t('plugins.myRequests')}</h2>
      <AppRequests revision={revision}/>
      {adding && <RequestDialog finished={()=>{setAdding(false);refresh(n=>n+1);}} cancel={()=>setAdding(false)}/>}
    </>}
  </section>;
}

function RequestDialog({finished,cancel}:{finished:()=>void;cancel:()=>void}) {
  const {t}=useText();
  const task=useTask();
  const [name,setName]=useState('');
  const [description,setDescription]=useState('');
  return <IssueDialog title={t('plugins.requestApp')} close={()=>{if (!task.busy) cancel();}}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      void task.run(async()=>{
        await send<PluginRequest>(userPath,'POST',pluginRequestInputSchema,{name,description});
        finished();
      });
    }}>
      <Input label={t('plugins.appName')} data-initial-focus value={name} maxLength={120} required
        onChange={event=>setName(event.target.value)}/>
      <Field label={t('plugins.appNeed')}>
        <textarea value={description} maxLength={2000} required rows={4} onChange={event=>setDescription(event.target.value)}/>
      </Field>
      <Notice {...task}/>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy || !name.trim() || !description.trim()}>{t('plugins.sendRequest')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}

export function AppRequests({review=false,revision=0}:{review?:boolean;revision?:number}) {
  const {t,date}=useText();
  const [localVersion,refresh]=useState(0);
  const path=review?adminPath:userPath;
  const list=usePages<PluginRequest|PluginRequestAdminEntry>(path,revision+localVersion);
  const task=useTask();
  async function decide(request:PluginRequest,status:'approved'|'declined') {
    await send<PluginRequest>(path+'/'+request.id,'PATCH',pluginRequestDecisionSchema,{status,revision:request.revision});
    refresh(n=>n+1);
  }
  return <section aria-label={t(review?'plugins.requests':'plugins.myRequests')}>
    <Notice {...task} error={task.error??list.error}/>
    {!list.loaded && !list.error && <Loading/>}
    {list.loaded && !list.items.length && <div className="plugin-empty">
      <Icon name="puzzle"/><strong>{t('plugins.noRequests')}</strong>
      {review && <p>{t('plugins.noReviewHelp')}</p>}
    </div>}
    <div className="plugin-list">{list.items.map(request=><article className="plugin-row" key={request.id}>
      <div className="plugin-request-heading">
        <h3>{request.name}</h3>
        <Badge variant={request.status==='approved'?'live':'neutral'} text={t(`plugins.request.${request.status}`)}/>
      </div>
      <p className="plugin-request-description">{request.description}</p>
      {review && 'requester' in request && <p className="muted">{t('plugins.requester',{name:request.requester.name})}</p>}
      <time className="muted" dateTime={request.createdAt}>{date(request.createdAt)}</time>
      {request.decidedAt && <span className="muted plugin-request-reviewed">{t('plugins.requestReviewed',{date:date(request.decidedAt)})}</span>}
      {review && request.status==='pending' && <div className="button-row plugin-request-actions">
        <button type="button" className="btn primary" disabled={task.busy}
          onClick={()=>void task.run(()=>decide(request,'approved'))}>{t('plugins.approveRequest')}</button>
        <button type="button" className="btn" disabled={task.busy}
          onClick={()=>void task.run(()=>decide(request,'declined'))}>{t('plugins.declineRequest')}</button>
      </div>}
      {review && request.status==='approved' && <p className="plugin-request-install">
        <Link to="/admin/plugins?install=1">{t('plugins.install')}</Link>
      </p>}
    </article>)}</div>
    {list.hasMore && <button type="button" className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </section>;
}
