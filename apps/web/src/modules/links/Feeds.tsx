import {useRef, useState} from 'react';
import {Link, useLocation, useOutletContext} from 'react-router-dom';
import type {LinksFeed, Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog, More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {FeedForm, feedPath, type SpreadsheetSeed} from './FeedForm';
import {spreadsheetPath, templatePath} from './paths';

export function ProfileDataLinks() {
  const {t} = useText();
  const {user} = useSession();
  if (!user?.actions?.includes('links.feeds.manage')) return null;
  return <section className="panel links-profile">
    <Icon name="sync" />
    <div><Link to={spreadsheetPath}>{t('links.subscriptions')}</Link><p>{t('links.profileHelp')}</p></div>
  </section>;
}

export function SpreadsheetFeeds() {
  const {user} = useSession();
  const {key, state} = useLocation() as {key: string; state: SpreadsheetSeed | null};
  if (!user?.actions?.includes('links.feeds.manage')) return <Notice error="FORBIDDEN" />;
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="links.sheets" /></HeaderContextSlot>
    <FeedManagement key={key} seed={state ?? undefined} />
  </>;
}

export function ProjectCalendarFeeds() {
  const {project} = useOutletContext<{project: Project}>();
  const {user} = useSession();
  if (!(project.readActions ?? project.actions).includes('project.view')) return <Notice error="NOT_FOUND" />;
  if (!user?.actions?.includes('links.feeds.manage')) return <Notice error="FORBIDDEN" />;
  return <FeedManagement key={project.id} projectId={project.id} />;
}

function FeedManagement({projectId, seed}: {projectId?: string; seed?: SpreadsheetSeed}) {
  const {t, date} = useText();
  const [creating, setCreating] = useState(!!seed);
  const [revoking, setRevoking] = useState<LinksFeed>();
  const [revision, setRevision] = useState(0);
  const add = useRef<HTMLButtonElement>(null);
  const params = new URLSearchParams(projectId ? {kind: 'calendar', projectId} : {kind: 'spreadsheet'});
  const list = usePages<LinksFeed>(feedPath + '?' + params, revision);
  const refresh = () => setRevision(value => value + 1);
  function focusAdd() {requestAnimationFrame(() => add.current?.focus());}
  return <section className="links-page links-feed-page">
    <header className="links-heading">
      <div>
        <h1>{t(projectId ? 'links.calendar' : 'links.sheets')}</h1>
        <p className="muted">{t(projectId ? 'links.calendarHelp' : 'links.sheetsHelp')}</p>
      </div>
      <button type="button" className="btn primary" ref={add} onClick={() => setCreating(true)}>
        <Icon name="plus" />{t('links.addFeed')}
      </button>
    </header>
    <p className="links-feed-privacy"><Icon name="lock" />{t('links.dataHelp')}</p>
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <EmptyState icon={projectId ? 'calendar' : 'grid'} title={t('links.noFeeds')}
      hint={t(projectId ? 'links.noCalendarFeeds' : 'links.noSpreadsheetFeeds')} />}
    {list.items.length > 0 && <ul className="links-collection">
      {list.items.map(feed => <li className="links-feed-row" key={feed.id}>
        <div><strong>{feed.name}</strong><time dateTime={feed.createdAt}>{date(feed.createdAt)}</time></div>
        <button type="button" className="btn" aria-label={t('links.revokeNamed', {name: feed.name})}
          onClick={() => setRevoking(feed)}>{t('links.revokeConfirm')}</button>
      </li>)}
    </ul>}
    {list.hasMore && <More busy={list.busy} more={list.more} />}
    {!projectId && <Link className="links-templates-link" to={templatePath}>{t('links.templates')} <Icon name="arrow" /></Link>}
    {creating && <FeedForm projectId={projectId} seed={seed} created={refresh} close={() => {setCreating(false); focusAdd();}} />}
    {revoking && <RevokeFeed feed={revoking} close={() => {setRevoking(undefined); focusAdd();}} revoked={refresh} />}
  </section>;
}

function RevokeFeed({feed, close, revoked}: {feed: LinksFeed; close: () => void; revoked: () => void}) {
  const {t} = useText();
  const task = useTask();
  function dismiss() {if (!task.busy) close();}
  return <IssueDialog title={t('links.revoke')} close={dismiss}>
    <div className="links-editor">
      <p>{t('links.revokePrompt', {name: feed.name})}</p>
      <Notice error={task.error} />
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" data-initial-focus disabled={task.busy} onClick={dismiss}>{t('issues.cancel')}</button>
        <button type="button" className="btn issue-delete-button" disabled={task.busy} onClick={() => void task.run(async () => {
          await command(feedPath + '/' + encodeURIComponent(feed.id), 'DELETE');
          revoked();
          close();
        })}>{t('links.revokeConfirm')}</button>
      </div>
    </div>
  </IssueDialog>;
}
