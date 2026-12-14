import { useRef, useState, type FormEvent } from 'react';
import {
  isObservabilityEvent,isSystemPolicyEvent,isTeamSiteEvent,isTqlReason, systemDirectoryWebhookAction, tqlMessage, webhookCreateSchema, webhookEventSchema, webhookEventScope, webhookPatchSchema, webhookRotateSchema,
  type WebhookEvent, type WebhookPatch, type WebhookSubscription, type WebhookTransport,
} from '@taskcup/shared';
import { RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { useSession } from '../../session';
import { UserSelect } from '../projects/UserSelect';
import { codeOf, useTask } from '../../ui/hooks';
import { QueryEditor, type QueryProblem } from '../query/QueryEditor';
import { WebhookDialog } from './dialog';
import { actorChange, readTextField } from './form-data';

type Issued = {item: WebhookSubscription; secret: string|null};
type EventGroup = 'issues' | 'comments' | 'projects' | 'sprints' | 'sso' | 'policies' | 'directory' | 'oauth' | 'automation' | 'settings' | 'observability' | 'teams' | 'chat' | 'security' | 'notifications' | 'siteExport';
function group(event: WebhookEvent): EventGroup {
  if (event.startsWith('notification.') || event === 'mail.template.changed' || event === 'mail.project-template.changed') return 'notifications';
  if (event.startsWith('admin-settings.') || event.startsWith('push.') || event === 'dashboard.system.changed' || event === 'api-limits.changed') return 'settings';
  if (event.startsWith('audit.') || event.startsWith('security-detect.')) return 'security';
  if (event==='site-export.project.imported') return 'projects';
  if (event.startsWith('site-export.')) return 'siteExport';
  if (isObservabilityEvent(event)) return 'observability';
  if (systemDirectoryWebhookAction(event) || event === 'access-requests.resolved') return 'directory';
  if (event.startsWith('automation.')) return 'automation';
  if (event.startsWith('chat.')) return 'chat';
  if (event === 'mcp.settings.changed' || isSystemPolicyEvent(event)) return 'policies';
  if (event.startsWith('oauth.')) return 'oauth';
  if (isTeamSiteEvent(event)) return 'teams';
  if (event.startsWith('sso.')) return 'sso';
  if (event.startsWith('workflow.approval.')) return 'issues';
  if (event.startsWith('goals.') || event.startsWith('categories.')) return 'projects';
  if (event === 'policies.classification.changed' || event.startsWith('project.') || event.startsWith('editor.') || event.startsWith('workflow.') || event.startsWith('permission-levels.') || event.startsWith('components.') || event.startsWith('screens.') || event === 'report.saved.changed' || event === 'issue-extras.project-property.changed') return 'projects';
  if (event.startsWith('sprint.')) return 'sprints';
  return event.startsWith('issue.comment') || event.startsWith('comment.') ? 'comments' : 'issues';
}
const groups: EventGroup[] = ['issues', 'comments', 'projects', 'sprints', 'teams', 'notifications', 'sso','policies','security','directory','oauth','automation','settings','observability','chat','siteExport'];
function availableEvents(project: boolean) {
  return webhookEventSchema.options.filter(event => project
    ? webhookEventScope(event) === 'project'
    : event !== 'access-requests.resolved');
}

export function WebhookForm({path, current, project, close, saved}: {
  path: string; current?: WebhookSubscription; project: boolean; close: () => void;
  saved: (item: WebhookSubscription, secret?: string) => void;
}) {
  const {t, locale, lookup} = useText();
  const form = useRef<HTMLFormElement>(null);
  const [tql, setTql] = useState(current?.tql ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [eventError, setEventError] = useState(false);
  const [problem, setProblem] = useState<QueryProblem>();
  const [transport,setTransport] = useState<WebhookTransport>(current?.transport ?? 'webhook');
  const chat = transport!=='webhook';
  const initialActorId = current && current.actorId !== current.ownerId ? current.actorId : '';
  const assign = !!useSession().user?.actions?.includes('tokens.accounts');
  const [actor, setActor] = useState(initialActorId);
  const eventsForScope = availableEvents(project);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const events:WebhookEvent[] = chat ? ['security-detect.alert.changed'] : data.getAll('events') as WebhookEvent[];
    setEventError(events.length === 0);
    setError(undefined);
    setProblem(undefined);
    if (!events.length) return;
    const name = readTextField(data,'name').trim();
    const url = readTextField(data,'url').trim();
    const actorId = assign ? readTextField(data,'actorId').trim().toLowerCase() : undefined;
    const enabled = data.has('enabled');
    const excludeBody = data.has('excludeBody');
    setBusy(true);
    try {
      if (!current) {
        const created = await send<Issued>(path, 'POST', webhookCreateSchema, {
          name,url,events,tql:chat?'':tql,enabled,actorId:actorId || null,transport,...(!chat && {excludeBody}),
        });
        saved(created.item, created.secret ?? undefined);
        return;
      }
      const patch: WebhookPatch = {};
      if (current.name !== name) patch.name = name;
      if (chat ? url.length>0 : current.url!==url) patch.url = url;
      if (events.length !== current.events.length || events.some(item => !current.events.includes(item))) patch.events = events;
      if (current.enabled !== enabled) patch.enabled = enabled;
      if (!chat && current.tql!==tql.trim()) patch.tql = tql;
      if (!chat && current.excludeBody!==excludeBody) patch.excludeBody=excludeBody;
      Object.assign(patch, actorChange(initialActorId, actorId));
      if (Object.keys(patch).length === 0) {
        close();
        return;
      }
      saved(await send<WebhookSubscription>(path+'/'+current.id, 'PATCH', webhookPatchSchema, {...patch,version:current.version}));
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === 'TQL_INVALID') {
        const details = cause.details as (Partial<QueryProblem> & {reason?: unknown; value?: string}) | undefined;
        setProblem({
          message: isTqlReason(details?.reason)
            ? lookup('query.diagnostic.' + details.reason,{value: details.value ?? ''}) ?? tqlMessage(details.reason,locale,details.value)
            : t('query.error.TQL_INVALID'),
          line:details?.line, column:details?.column, offset:details?.offset,
        });
      } else setError(codeOf(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <WebhookDialog title={t(current ? 'webhooks.editTitle' : 'webhooks.create')} close={close} busy={busy} wide>
      <form className="stack webhook-form" ref={form} onSubmit={event => void submit(event)}>
        {!project && !current && <Field label={t('webhooks.transport')}>
          <select value={transport} onChange={event => {
            setTransport(event.target.value as WebhookTransport);
            setEventError(false);
          }}>
            <option value="webhook">{t('webhooks.transport.webhook')}</option>
            <option value="slack">{t('webhooks.transport.slack')}</option>
            <option value="teams">{t('webhooks.transport.teams')}</option>
          </select>
        </Field>}
        <div className="webhook-form-fields">
          <Input name="name" label={t('webhooks.name')} required maxLength={120} defaultValue={current?.name} autoFocus />
          <Input name="url" label={t('webhooks.endpoint')} type="url" required={!chat || !current} maxLength={8192}
            defaultValue={chat?undefined:current?.url} placeholder={chat?current?.url:undefined}
            hint={chat ? current?'webhooks.chatEditHint':transport==='teams'?'webhooks.teamsHint':'webhooks.slackHint':undefined}
            autoComplete="off" spellCheck={false} />
        </div>
        {chat ? <p className="muted webhook-field-hint">{t('webhooks.chatEventHint')}</p> : <>
        <fieldset className="webhook-event-picker">
          <legend>{t('webhooks.events')}</legend>
          <div className="webhook-event-groups">
            {groups.filter(key => eventsForScope.some(event => group(event) === key)).map(key => (
              <fieldset className="webhook-event-group" key={key}>
                <legend>{t(`webhooks.${key}`)}</legend>
                {eventsForScope.filter(event => group(event) === key).map(event => (
                  <label key={event} className="webhook-check">
                    <input type="checkbox" name="events" value={event} defaultChecked={current?.events.includes(event)}
                      onChange={() => setEventError(false)} />
                    {lookup('webhooks.event.'+event) ?? event}
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
          {eventError && <p className="notice error" role="alert">{t('webhooks.eventsRequired')}</p>}
        </fieldset>
        <div>
          <QueryEditor value={tql} change={value => {setTql(value);setProblem(undefined);}} maxLength={8192}
            run={() => form.current?.requestSubmit()} problem={problem} />
          <p className="muted webhook-field-hint">{t('webhooks.filterHelp')}</p>
        </div>
        </>}
        {assign && <div>
          <UserSelect path="/service-accounts" name="actorId" label={t('webhooks.actor')} value={actor} onChange={setActor}
            optional={t('webhooks.ownerDelivery')} searchLabel={t('webhooks.findAccount')}
            initial={initialActorId ? {id: initialActorId, name: t('webhooks.assignedAccount'), serviceAccount: true} : undefined} />
          <p className="muted webhook-field-hint">{t(project ? 'webhooks.actorHelp' : 'webhooks.globalActorHelp')}</p>
        </div>}
        <label className="webhook-check webhook-enabled">
          <input type="checkbox" name="enabled" defaultChecked={current?.enabled ?? true} />
          {t('webhooks.enabled')}
        </label>
        <div>
          <label className="webhook-check">
            <input type="checkbox" name="excludeBody" defaultChecked={current?.excludeBody ?? false}
              aria-describedby="webhook-exclude-body-hint" />
            {t('webhooks.excludeBody')}
          </label>
          <p className="muted webhook-field-hint" id="webhook-exclude-body-hint">{t('webhooks.excludeBodyHelp')}</p>
        </div>
        <Notice error={error} />
        <div className="button-row webhook-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={busy}>{t('workspace.cancel')}</button>
          <button className="btn primary" disabled={busy}>{t('workspace.save')}</button>
        </div>
      </form>
    </WebhookDialog>
  );
}

export function RotateForm({path, close, saved}: {path:string; close:()=>void; saved:(result:Issued)=>void}) {
  const {t} = useText();
  const task = useTask();
  return (
    <WebhookDialog title={t('webhooks.rotate')} close={close} busy={task.busy}>
      <form className="stack" onSubmit={event => {
        event.preventDefault();
        const minutes = Number(new FormData(event.currentTarget).get('overlap'));
        void task.run(async () => saved(await send<Issued>(path+'/rotate','POST',webhookRotateSchema,{overlapSeconds:minutes*60})));
      }}>
        <p className="muted">{t('webhooks.rotateHelp')}</p>
        <Input name="overlap" type="number" label={t('webhooks.overlap')} min={1} max={1440} defaultValue={60} required/>
        <Notice error={task.error}/>
        <div className="button-row webhook-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
          <button className="btn primary" disabled={task.busy}>{t('webhooks.rotate')}</button>
        </div>
      </form>
    </WebhookDialog>
  );
}
