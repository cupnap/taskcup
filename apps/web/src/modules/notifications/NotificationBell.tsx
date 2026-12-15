import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { Notification, NotificationDisplayChange } from '@taskcup/shared';
import { command } from '../../client';
import { useText, type MessageKey } from '../../i18n';
import { useUserEvents } from '../../realtime';
import { useSession } from '../../session';
import { Icon } from '../../ui/icon';
import { Loading, Notice } from '../../ui/components';
import { codeOf, usePages, useResource, useTask } from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';
import { deliverQueuedExport } from '../export/download';
import { exportsPage, safeExportDownloadPath } from '../export/job-paths';
import { issuePage, projectPath } from '../issues/api';

export function NotificationBell() {
  const {user} = useSession();
  return user ? <Bell key={user.id} userId={user.id} /> : null;
}

function Bell({userId}: {userId: string}) {
  const {t, number} = useText();
  const {key: locationKey,search} = useLocation();
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const id = useId();
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const unread = useResource<{count: number}>('/notifications/unread-count');
  const count = unread.data?.count ?? 0;
  const refresh = () => {
    unread.refresh();
    setVersion((value) => value + 1);
  };
  useUserEvents(userId, 'notification.changed', refresh, refresh);
  useEffect(() => {
    const fromPush = new URLSearchParams(search).get('openNotifications') === '1';
    setOpen(fromPush);
    if (fromPush) trigger.current?.focus();
  }, [locationKey,search]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !control.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div className="notification-control" ref={control}>
      <button
        type="button"
        className="icon-btn notification-toggle"
        ref={trigger}
        aria-label={t('notifications.title')}
        aria-describedby={unread.data ? id + '-count' : undefined}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => { if (!open) unread.refresh(); setOpen(!open); }}
      >
        <Icon name="bell" />
        {count > 0 && <span className="notification-badge" aria-hidden="true">
          {count > 99 ? t('notifications.badgeOverflow', {count: number(99)}) : number(count)}
        </span>}
      </button>
      {unread.data && <span className="sr-only" id={id + '-count'}>
        {t('notifications.unreadCount', {count: number(count)})}
      </span>}
      {open && <NotificationPanel id={id} count={count} countError={unread.error}
        version={version} refresh={refresh} close={() => setOpen(false)} />}
    </div>
  );
}

function NotificationPanel({id, count, countError, version, refresh, close}: {
  id: string; count: number; countError?: string; version: number;
  refresh: () => void; close: () => void;
}) {
  const {t} = useText();
  const demo = useDemoMode();
  const [unread, setUnread] = useState(false);
  const [unavailableExports, setUnavailableExports] = useState<ReadonlySet<string>>(() => new Set());
  const list = usePages<Notification>(unread ? '/notifications?unread=true' : '/notifications', version);
  const task = useTask();
  const hasUnread = count > 0 || list.items.some(({read}) => !read);

  function mark(item?: Notification) {
    if (demo || item?.read || task.busy) return;
    void task.run(async () => {
      const url = item ? '/notifications/' + encodeURIComponent(item.id) + '/read' : '/notifications/read-all';
      await command(url, 'PATCH');
      refresh();
    });
  }
  return (
    <section className="notification-panel" id={id} aria-labelledby={id + '-heading'}>
      <div className="notification-panel-heading">
        <h2 id={id + '-heading'}>{t('notifications.title')}</h2>
        {!demo && <button type="button" className="text-btn" disabled={task.busy || !hasUnread} onClick={() => mark()}>
          {t('notifications.readAll')}
        </button>}
      </div>
      <div className="notification-filters">
        <button type="button" aria-pressed={!unread} onClick={() => setUnread(false)}>{t('notifications.all')}</button>
        <button type="button" aria-pressed={unread} onClick={() => setUnread(true)}>{t('notifications.unread')}</button>
      </div>
      <div className="notification-panel-body" aria-busy={list.busy}>
        {(task.error || list.error || countError) && (
          <div className="notification-feedback">
            <Notice error={task.error || list.error || countError} />
            {(list.error || countError) && <button type="button" className="text-btn" onClick={refresh}>
              {t('workspace.retry')}
            </button>}
          </div>
        )}
        {!list.loaded && list.busy && <div className="notification-feedback"><Loading /></div>}
        {list.loaded && !list.items.length && (
          <p className="notification-feedback notification-empty">{t(unread ? 'notifications.unreadEmpty' : 'notifications.empty')}</p>
        )}
        {list.items.length > 0 && (
          <ul className="notification-list">
            {list.items.map((item) => (
              <NotificationRow
                key={item.id}
                item={item}
                open={() => { mark(item); close(); }}
                mark={demo ? undefined : () => mark(item)}
                busy={task.busy}
                needsNewExport={unavailableExports.has(item.id)}
                exportAccessChanged={() => setUnavailableExports(ids => ids.has(item.id) ? ids : new Set(ids).add(item.id))}
              />
            ))}
          </ul>
        )}
        {list.hasMore && <div className="notification-feedback">
          <button type="button" className="text-btn" disabled={list.busy} onClick={list.more}>
            {t('workspace.more')}
          </button>
        </div>}
      </div>
    </section>
  );
}

const fieldAliases: Record<string, string> = {
  approvalRequested: 'workflow.approvalRequested',
  approvalStatus: 'workflow.approvalStatus',
  approvalPeople: 'workflow.approvalPeople',
  approvalDecision: 'workflow.approvalDecision',
  team: 'teams.field',
  parentId: 'issues.field.parent',
  priorityId: 'issues.field.priority',
  typeId: 'issues.field.type',
  storyPoints: 'boards.storyPoints',
  resolution: 'workflow.resolution',
  fixVersions: 'releases.fixVersions',
  affectedVersions: 'releases.affectedVersions',
  originalEstimate: 'worklog.originalEstimate',
  remainingEstimate: 'worklog.remainingEstimate',
  timeSpent: 'worklog.timeSpent',
  key: 'issue-ops.history.issueKey',
  projectId: 'issue-ops.history.projectId',
  archivedAt: 'issue-ops.history.archivedAt',
  deletedAt: 'issue-ops.history.deletedAt',
};

const systemNotices:Record<string,[string,MessageKey]>={
  'mail.smtp.paused':['/admin/mail','mail.smtpPausedNotice'],
  'plugins.request.pending':['/admin/plugins?tab=requests','plugins.requestsNotice'],
  'sso.domain.claimed':['/profile','notifications.domainClaimed'],
  'sso.domain.released':['/profile','notifications.domainReleased'],
  'sso.domain.grace':['/admin/sso?section=domains','notifications.domainGrace'],
  'sso.group-sync.conflict':['/projects','notifications.ssoGroupConflict'],
  'directory-sync.project-without-administrator':['/admin/audit','notifications.directoryProjectWithoutAdministrator'],
  'crm.authorization-required':['/projects','crm.reconnectNotice'],
  'incidents.sentry.authorization-required':['/projects','incidents.sentryReconnectNotice'],
  'peer-sync.authorization-required':['/projects','peer-sync.reconnectNotice'],
};
const accessRequestLabels = {
  review:'notifications.accessRequestReview',
  approved:'notifications.accessRequestApproved',
  declined:'notifications.accessRequestDeclined',
} as const;

function ExportNotificationLink({downloadUrl, open, needsNewExport, exportAccessChanged}: {
  downloadUrl: string | null; open: () => void; needsNewExport: boolean; exportAccessChanged: () => void;
}) {
  const {t} = useText();
  const download = useTask();
  const url = safeExportDownloadPath(downloadUrl);
  const fallback = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (needsNewExport && document.activeElement === document.body) fallback.current?.focus();
  }, [needsNewExport]);
  return <>
    {url && !needsNewExport
      ? <a className="notification-task-link" href={url} download aria-disabled={download.busy || undefined} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
          open();
          return;
        }
        event.preventDefault();
        if (!download.busy) void download.run(async () => {
          try {
            await deliverQueuedExport(url);
          } catch (error) {
            if (codeOf(error) !== 'EXPORT_ACCESS_CHANGED') throw error;
            exportAccessChanged();
            return;
          }
          open();
        });
      }}>{t('export.readyNotice')}</a>
      : <Link ref={fallback} className="notification-task-link" to={exportsPage} onClick={open}>
        {t(needsNewExport ? 'export.jobNeedsNewExport' : 'export.readyNotice')}
      </Link>}
    <Notice error={needsNewExport ? 'EXPORT_ACCESS_CHANGED' : download.error} />
  </>;
}

function NotificationRow({item, open, mark, busy, needsNewExport, exportAccessChanged}: {
  item: Notification; open: () => void; mark?: () => void; busy: boolean;
  needsNewExport: boolean; exportAccessChanged: () => void;
}) {
  const {t, date, locale, lookup, number} = useText();
  const task = item.issue;
  const sprint = item.sprint;
  const release = item.release;
  const exportJob = item.exportJob;
  const systemNotice = systemNotices[item.systemNotice ?? ''];
  const request = item.accessRequest;
  const requestPath = request?.kind === 'review' ? request.projectId
    ? projectPath(request.projectId) + '/settings/access-requests' : '/admin/access-requests'
    : request?.issueKey ? issuePage(request.issueKey) : request?.projectId ? projectPath(request.projectId) : request ? '/projects' : null;
  const webhook = item.webhook;
  const path = requestPath ?? (systemNotice ? systemNotice[0] : task && !task.deleted ? issuePage(task.key) : sprint ? projectPath(sprint.projectId) + '/boards?' +
    new URLSearchParams({board: sprint.boardId, view: 'backlog'}) :
    release ? projectPath(release.projectId) + '/releases/' + release.id : webhook?.id ?
    (webhook.projectId ? projectPath(webhook.projectId)+'/settings/webhooks' : '/admin/webhooks') + '?webhook='+encodeURIComponent(webhook.id) : null);
  const label = request ? t(accessRequestLabels[request.kind]) : systemNotice ? t(systemNotice[1])
    : task?.title ?? sprint?.name ?? release?.name ?? webhook?.name;
  const fieldList = new Intl.ListFormat(locale);
  function changeLabel(change: NotificationDisplayChange) {
    if (change.kind === 'commented' && change.count)
      return t('notifications.commentCount', {count: change.count});
    const fields = change.fields?.flatMap((field) => {
      const label = change.fieldNames?.[field] ?? lookup(fieldAliases[field] ?? 'issues.field.' + field);
      return label ? [label] : [];
    });
    const label = change.customEventName ?? (change.kind === 'updated' && fields?.length
      ? t('notifications.updatedFields', {fields: fieldList.format(fields)})
      : t(`notifications.change.${change.kind}`));
    return change.count ? t('notifications.repeated', {label, count: number(change.count)}) : label;
  }

  return (
    <li className="notification-item" data-unread={!item.read}>
      <div className="notification-item-content">
        {exportJob ? <ExportNotificationLink downloadUrl={exportJob.downloadUrl} open={open}
          needsNewExport={needsNewExport} exportAccessChanged={exportAccessChanged} /> : path && label ? (
          <Link className="notification-task-link" to={path} onClick={open}>
            {task && <code dir="ltr">{task.key}</code>} <span>{label}</span>
          </Link>
        ) : task?.deleted ? <span className="notification-task-link"><code dir="ltr">{task.key}</code> <span>{task.title}</span></span>
          : webhook ? <span>{t('notifications.webhookTitle')}</span> :
          <span className="notification-unavailable"><Icon name="lock" />{t('notifications.unavailable')}</span>}
        <div className="notification-metadata">
          {item.actor?.name && <span>{item.actor.name}</span>}
          <time dateTime={item.createdAt}>{date(item.createdAt)}</time>
        </div>
        {webhook && <p>{t(`notifications.webhook.${webhook.reason}`)}</p>}
        {(path || task?.deleted) && item.changes.length > 0 && (
          <ul className="notification-changes">
            {item.changes.map((change, index) => (
              <li key={index}>
                {change.commentId && path ? (
                  <Link to={path + '#comment-' + encodeURIComponent(change.commentId)} onClick={open}>
                    {changeLabel(change)}
                  </Link>
                ) : changeLabel(change)}
              </li>
            ))}
            {item.moreChanges !== undefined && <li className="notification-more">
              {t('notifications.moreChanges', {count: number(item.moreChanges)})}
            </li>}
          </ul>
        )}
      </div>
      {mark && !item.read && <button type="button" className="icon-btn notification-mark"
        aria-label={t('notifications.readOne')} title={t('notifications.readOne')} disabled={busy} onClick={mark}>
        <Icon name="checkSquare" />
      </button>}
    </li>
  );
}
