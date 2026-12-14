import { useState } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import { idSchema, webhookPatchSchema, type Project, type WebhookSubscription } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { SecretDialog, WebhookDialog } from './dialog';
import { RotateForm, WebhookForm } from './forms';
import { Journal } from './Journal';

type Overlay = 'create' | 'edit' | 'rotate' | 'delete';
type Issued = {secret: string; until: string | null};

const selectedId = (value: string | null) => value && idSchema.safeParse(value).success ? value : null;

export function GlobalWebhooks() {
  const {user} = useSession();
  return user?.actions?.includes('webhook.manage')
    ? <Webhooks path="/admin/webhooks" canWrite/>
    : <Notice error="FORBIDDEN"/>;
}

export function ProjectWebhooks() {
  const {base, project} = useOutletContext<{base:string; project:Project}>();
  if (!(project.readActions ?? project.actions).includes('webhook.project.manage')) return <Notice error="FORBIDDEN"/>;
  return <Webhooks key={base} path={base+'/webhooks'} project canWrite={!project.archived}/>;
}

function Webhooks({path, project=false, canWrite}: {path:string; project?:boolean; canWrite:boolean}) {
  const {t} = useText();
  const [params, setParams] = useSearchParams();
  const id = selectedId(params.get('webhook'));
  const deliveryId = selectedId(params.get('delivery'));
  const [overlay, setOverlay] = useState<Overlay>();
  const [issued, setIssued] = useState<Issued>();
  const [version, setVersion] = useState(0);
  const selected = useResource<WebhookSubscription>(id ? path+'/'+id : null);
  const current = selected.data;
  function refresh() {
    setVersion(v => v+1);
    selected.refresh();
  }
  function save(item: WebhookSubscription, secret?: string) {
    refresh();
    setOverlay(undefined);
    if (secret) setIssued({secret,until:item.previousSecretUntil});
  }
  function open(selectedId: string | null, detailId?: string | null) {
    const next = new URLSearchParams(params);
    if (selectedId) next.set('webhook',selectedId);
    else next.delete('webhook');
    if (detailId) next.set('delivery',detailId);
    else next.delete('delivery');
    setParams(next, {replace:id === selectedId});
  }
  const headerTools = (
    <div className="button-row webhook-heading-tools">
      <Link className="btn webhook-help" to="/api-reference#webhook-signatures"><Icon name="book"/>{t('webhooks.signatureHelp')}</Link>
      {!id && canWrite && (
        <button className="btn primary" type="button" onClick={() => setOverlay('create')}>
          <Icon name="plus"/>{t('webhooks.create')}
        </button>
      )}
    </div>
  );
  return (
    <section className="webhook-manager">
      {project ? (
        <div className="page-heading webhook-project-heading"><h2>{t('webhooks.title')}</h2>{headerTools}</div>
      ) : <Title title={t('webhooks.title')}>{headerTools}</Title>}
      {id ? (
        <>
          <button className="text-btn webhook-back" type="button" onClick={() => open(null)}>
            <Icon name="arrow"/>{t('webhooks.back')}
          </button>
          <Notice error={selected.error}/>
          {!current && !selected.error && <Loading/>}
          {current && <WebhookDetail key={current.id} item={current} path={path+'/'+current.id} canWrite={canWrite}
            change={setOverlay} refresh={refresh} revision={version} deliveryId={deliveryId} openDelivery={selected => open(id, selected)}/>}
        </>
      ) : <SubscriptionList path={path} revision={version} open={open}/>}
      {canWrite && (overlay === 'create' || (overlay === 'edit' && current)) && (
        <WebhookForm current={overlay === 'edit' ? current : undefined} path={path} project={project}
          close={() => setOverlay(undefined)} saved={save}/>
      )}
      {canWrite && overlay === 'rotate' && current && (
        <RotateForm path={path+'/'+current.id} close={() => setOverlay(undefined)} saved={({item,secret}) => save(item,secret ?? undefined)}/>
      )}
      {canWrite && overlay === 'delete' && current && (
        <DeleteDialog item={current} path={path+'/'+current.id} close={() => setOverlay(undefined)} deleted={() => {
          setOverlay(undefined);
          open(null);
          refresh();
        }}/>
      )}
      {issued && <SecretDialog secret={issued.secret} previousUntil={issued.until} close={() => setIssued(undefined)}/>}
    </section>
  );
}

function HealthBadge({item}: {item: WebhookSubscription}) {
  const {t} = useText();
  const state = item.state === 'active' && item.failureSince ? 'failing' : item.state;
  if(item.oauthDetached)
    return <Badge text={t('webhooks.oauthDetached')} variant="webhook-warning"/>;
  if(!item.oauthAutoRenew&&item.oauthExpiresAt&&Date.parse(item.oauthExpiresAt)<=Date.now())
    return <Badge text={t('webhooks.oauthExpired')} variant="neutral"/>;
  if(state==='active'&&item.oauthDeliveryGapSince)
    return <Badge text={t('webhooks.oauthGapBadge')} variant="webhook-warning"/>;
  if(state==='active'&&item.oauthReconnectRequired)
    return <Badge text={t('webhooks.oauthReconnectBadge')} variant="webhook-warning"/>;
  return <Badge text={t(`webhooks.${state}`)} variant={state === 'active' ? 'live' :
    state === 'disabled' ? 'neutral' : 'webhook-warning'}/>;
}

function SubscriptionList({path, revision, open}: {path:string; revision:number; open:(id:string)=>void}) {
  const {t, date} = useText();
  const list = usePages<WebhookSubscription>(path,revision);
  return (
    <>
      <Notice error={list.error}/>
      {!list.loaded && !list.error && <Loading/>}
      {list.loaded && !list.items.length && (
        <div className="empty webhook-empty">
          <span className="webhook-empty-icon"><Icon name="link"/></span>
          <strong>{t('webhooks.empty')}</strong>
          <p>{t('webhooks.emptyHelp')}</p>
        </div>
      )}
      {list.items.length > 0 && (
        <div className="table-panel webhook-table">
          <table>
            <thead><tr>
              <th scope="col">{t('webhooks.name')}</th>
              <th scope="col">{t('webhooks.state')}</th>
              <th scope="col">{t('webhooks.healthSuccess')}</th>
              <th scope="col"><span className="sr-only">{t('webhooks.journal')}</span></th>
            </tr></thead>
            <tbody>{list.items.map(item => (
              <tr key={item.id}>
                <td className="webhook-row-title"><strong>{item.name}</strong><small dir="ltr" title={item.url}>{item.url}</small></td>
                <td data-label={t('webhooks.state')}><HealthBadge item={item}/></td>
                <td data-label={t('webhooks.healthSuccess')}>{item.lastSuccessAt ? date(item.lastSuccessAt) : t('webhooks.noValue')}</td>
                <td className="webhook-row-tools">
                  <button type="button" className="btn" onClick={() => open(item.id)}>{t('webhooks.journal')}</button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </>
  );
}

function WebhookDetail({item, path, change, refresh, revision, deliveryId, openDelivery, canWrite}: {
  item: WebhookSubscription; path:string; change:(overlay:Overlay)=>void; refresh:()=>void; revision:number;
  deliveryId:string|null; openDelivery:(id:string|null)=>void; canWrite:boolean;
}) {
  const {t, date, direction} = useText();
  const task = useTask();
  const chat = item.transport && item.transport!=='webhook';
  const reconnect=!item.oauthDetached && !item.oauthAutoRenew && (item.oauthReconnectRequired || item.oauthDeliveryGapSince);
  const dateOrEmpty = (value: string | null) => value ? date(value) : t('webhooks.noValue');
  return (
    <>
      <section className="panel webhook-overview">
        <div className="webhook-section-heading webhook-details-heading">
          <div className="webhook-detail-name">
            <h2>{item.name}</h2>
            <p dir={chat ? undefined : 'ltr'} title={item.url}>{chat ? t('webhooks.endpointWithTransport',{
              transport:t(`webhooks.transport.${item.transport!}`),endpoint:direction === 'rtl' ? '\u2066' + item.url + '\u2069' : item.url,
            }) : item.url}</p>
          </div>
          <HealthBadge item={item}/>
        </div>
        {item.pauseReason && <p className="webhook-health-notice">{t(`webhooks.${item.pauseReason}`)}</p>}
        <dl className="webhook-health">
          <div><dt>{t('webhooks.healthSuccess')}</dt><dd>{dateOrEmpty(item.lastSuccessAt)}</dd></div>
          <div><dt>{t('webhooks.healthFailure')}</dt><dd>{dateOrEmpty(item.lastFailureAt)}</dd></div>
          {item.failureSince && <div><dt>{t('webhooks.failureSince')}</dt><dd>{date(item.failureSince)}</dd></div>}
          {item.oauthExpiresAt && <div><dt>{t('webhooks.oauthExpiry')}</dt><dd>{date(item.oauthExpiresAt)}</dd></div>}
          {item.previousSecretUntil && Date.parse(item.previousSecretUntil) > Date.now() && (
            <div><dt>{t('webhooks.overlapUntil')}</dt><dd>{date(item.previousSecretUntil)}</dd></div>
          )}
        </dl>
        {item.oauthManaged && <p className="muted">{t('webhooks.oauthManaged')}</p>}
        {item.oauthAutoRenew && <p className="muted">{t('webhooks.oauthAutoRenew')}</p>}
        {item.oauthDeliveryGapSince && <p role="status" className="webhook-health-notice">
          {t('webhooks.oauthDeliveryGap',{date:date(item.oauthDeliveryGapSince)})}
        </p>}
        {reconnect && <div className="webhook-reconnect">
          <p>{t(item.oauthReconnectRequired ? 'webhooks.oauthReconnectBefore' : 'webhooks.oauthReconnectAfter')}</p>
          <details>
            <summary>{t('webhooks.oauthReconnectHelp')}</summary>
            <p>{t('webhooks.oauthReconnectSteps')}</p>
          </details>
        </div>}
        {item.pluginKey && <p className="webhook-health-notice">
          {t('webhooks.pluginManaged')} <Link to={'/admin/plugins?plugin='+encodeURIComponent(item.pluginKey)}>{item.pluginKey}</Link>
        </p>}
        {canWrite && !item.pluginKey && !item.oauthManaged && (
          <div className="button-row webhook-controls">
            <button className="btn" type="button" onClick={() => change('edit')} disabled={task.busy}>{t('webhooks.edit')}</button>
            <button className="btn" type="button" disabled={task.busy || !item.enabled} onClick={() => {
              void task.run(async () => {await command(path+'/test');refresh();},'webhooks.testQueued');
            }}>{t('webhooks.sendTest')}</button>
            {!chat && <button className="btn" type="button" disabled={task.busy} onClick={() => change('rotate')}>{t('webhooks.rotate')}</button>}
            <button className="btn" type="button" disabled={task.busy} onClick={() => {
              void task.run(async () => {await send(path,'PATCH',webhookPatchSchema,{enabled:!item.enabled,version:item.version});refresh();});
            }}>{t(item.enabled ? 'webhooks.disable' : 'webhooks.enable')}</button>
            <button className="text-btn danger" type="button" disabled={task.busy} onClick={() => change('delete')}>{t('webhooks.remove')}</button>
          </div>
        )}
        <Notice error={task.error} success={task.success}/>
      </section>
      <Journal path={path} revision={revision} deliveryId={deliveryId} onRefresh={refresh} open={openDelivery}
        canWrite={canWrite && !item.pluginKey && !item.oauthManaged} enabled={item.enabled}/>
    </>
  );
}

function DeleteDialog({item, path, close, deleted}: {item:WebhookSubscription; path:string; close:()=>void; deleted:()=>void}) {
  const {t} = useText();
  const task = useTask();
  return (
    <WebhookDialog title={t('webhooks.remove')} close={close} busy={task.busy}>
      <div className="stack">
        <p>{t('webhooks.removePrompt',{name:item.name})}</p>
        <Notice error={task.error}/>
        <div className="button-row webhook-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
          <button className="btn dangerous" type="button" disabled={task.busy} onClick={() => {
            void task.run(async () => {await command(path,'DELETE');deleted();});
          }}>{t('webhooks.remove')}</button>
        </div>
      </div>
    </WebhookDialog>
  );
}
