import {usePageTitle, useSiteFeature} from '../admin-settings/presentation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useOutletContext, useParams, type LinkProps } from 'react-router-dom';
import type { DomainEvent, Issue, IssuePatch, IssueScreens, IssueSearchResult, IssueWatchState, Project } from '@taskcup/shared';
import { command } from '../../client';
import {forgetOfflineIssue,readOffline} from '../../pwa/storage';
import {refreshOfflineLease} from '../../pwa/sync';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { useSession } from '../../session';
import { Loading, Notice } from '../../ui/components';
import { codeOf, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueAgentAction } from '../ai-agents/IssueAgentAction';
import {AiIssueAssistant} from '../ai/IssueAssistant';
import {IssueExport} from '../export/IssueExport';
import { IssueActions } from '../issue-ops/IssueActions';
import { useKeyboardCommand } from '../keyboard/commands';
import { IssueFlagButton, IssueVote, IssueWatcherList } from '../issue-extras/Participation';
import { isFlagged } from '../issue-extras/values';
import { HeaderContextSlot, ProjectBreadcrumbs } from '../workspace/header-context';
import { ProjectArchiveBanner, useReportIssueArchive } from '../workspace/project-archive';
import {useIssueVisit} from '../views/navigation-state';
import { IssueActivity } from './Activity';
import { issuePage, issuePath, patchIssue, projectPath, useIssueMembers, useIssueOptions } from './api';
import { IssueAttachments } from './Attachments';
import { IssueDialog } from './common';
import { IssueDetails, IssueTitle } from './Fields';
import { useIssueBrowseNavigation } from './keyboard-navigation';
import { IssueChildren, IssueLinks, IssueRelations } from './Related';

import {fieldOnScreen, issueEditorAccess} from '../screens/issue-ui';
import { EditIssue } from '../screens/EditIssue';
import {IssuePluginModules,PluginSlots} from '../plugin-host/PluginSlots';
import {IssueFormsPanel} from '../forms/IssueFormsPanel';
import {IssueSourceAccess} from '../peer-sync/IssueSourceAccess';
import {IssueLinkPreviewProvider} from '../plugin-host/IssueLinkPreviews';
import {useDemoMode, useOfflineEnabled} from '../demo/Demo';

export function BrowseIssue() {
  const {issueKey} = useParams();
  const {hash} = useLocation();
  useIssueBrowseNavigation(issueKey);
  return issueKey ? <IssueCard key={issueKey} issueKey={issueKey} commentHash={hash} /> : null;
}

function invalidatesIssuePresentation(event:DomainEvent) {
  return event.type === 'issue-ops.moved' ||
    (event.type === 'issue.updated' && event.payload.fields.some(field => field === 'typeId' || field === 'securityLevelId'));
}

function useOfflineIssue(offlineOwner:string|undefined, issueKey:string, issue:Issue|undefined, error:string|undefined) {
  useEffect(() => {
    if (offlineOwner === undefined || readOffline()?.userId !== offlineOwner) return;
    if (!issue) {
      if (error === 'NOT_FOUND' || error === 'FORBIDDEN') void forgetOfflineIssue(offlineOwner,issueKey);
      return;
    }
    let active = true;
    void refreshOfflineLease([issue.id],lease=>active && lease.userId===offlineOwner,issue.id).catch(() => undefined);
    return () => { active = false; };
  }, [offlineOwner,issue,error,issueKey]);
}

export function IssueCard({issueKey, compact, changed, close, commentHash, browseLink}: {
  issueKey: string;
  compact?: boolean;
  commentHash?: string;
  changed?: (id: string) => void;
  close?: () => void;
  browseLink?: Pick<LinkProps, 'state' | 'onClick'>;
}) {
  const {t} = useText();
  const {user} = useSession();
  const demo = useDemoMode();
  const entry = useResource<Issue>(issuePath(issueKey));
  const issue = entry.data;
  useIssueVisit(issue?.id);
  usePageTitle(!compact && issue && !entry.error ? issue.key + ' · ' + issue.title : undefined);
  const presentation = useResource<IssueScreens>(issuePath(issueKey) + '/screens');
  const path = issue ? projectPath(issue.projectId) + '/issues' : '';
  const project = useResource<Project>(issue && (!compact || issue.archivedAt) ? projectPath(issue.projectId) : null);
  const projectContext = useOutletContext<{project?: Project} | null>();
  const archived = !compact && issue?.archived === true;
  useReportIssueArchive(archived);
  const nav = useNavigate();
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState<'edit' | 'assign'>();
  const assignmentTask = useTask();
  const editorOpener = useRef<HTMLElement | null>(null);
  const fullPage = useRef<HTMLAnchorElement>(null);
  const refreshSections = useCallback(() => setVersion((value) => value + 1), []);
  const options = useIssueOptions(issue?.projectId);
  const members = useIssueMembers(issue?.projectId);
  const parent = useResource<IssueSearchResult | null>(issue?.parentId ? issuePath(issue.key) + '/parent' : null);
  useOfflineIssue(useOfflineEnabled() && user && !user.anonymous ? user.id : undefined, issueKey, issue, entry.error);
  const canonicalKey = issue?.key;
  useEffect(() => {
    if (!compact && canonicalKey && canonicalKey !== issueKey)
      void nav(issuePage(canonicalKey) + (commentHash ?? ''), {replace:true});
  }, [canonicalKey, compact, issueKey, commentHash, nav]);
  const refresh = () => {
    entry.refresh();
    parent.refresh();
    refreshSections();
  };
  const resync = () => {
    refresh();
    options.refresh();
    presentation.refresh();
    project.refresh();
  };
  async function save(fields: IssuePatch) {
    try {
      await patchIssue(issueKey, fields);
    } catch (error) {
      if (fields.expectedAssigneeId !== undefined && codeOf(error) === 'CONFLICT') entry.refresh();
      throw error;
    }
    if (fields.typeId) presentation.refresh();
    refresh();
    if (issue) changed?.(issue.id);
  }
  const editScreen = presentation.data?.edit ?? null;
  const {canAssign, showEdit} = issueEditorAccess(issue, presentation.data);
  function openEditor(mode: 'edit' | 'assign') {
    editorOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEditing(mode);
  }
  function closeEditor() {
    setEditing(undefined);
    restoreEditorOpener(editorOpener.current);
  }
  const openEdit = () => openEditor('edit');
  useKeyboardCommand(showEdit ? {
    id: 'edit-issue', label: t('screens.editIssue'), keys: 'e', group: 'issue', run: openEdit,
  } : undefined);
  useKeyboardCommand(canAssign ? {
    id: 'assign-issue', label: t('issues.assignIssue'), keys: 'a', group: 'issue', run: () => openEditor('assign'),
  } : undefined);
  useKeyboardCommand(compact ? {
    id: 'open-selected-issue', label: t('issues.openPage'), keys: 'o', group: 'navigation', run: () => fullPage.current?.click(),
  } : undefined);
  const assignable = (project.data ?? projectContext?.project)?.actions.includes('issue.assignable');
  useKeyboardCommand(canAssign && issue && assignable && user && !user.anonymous &&
    issue.assigneeId !== user.id && !assignmentTask.busy ? {
      id: 'assign-issue-self', label: t('issues.assignToMe'), keys: 'i', group: 'issue',
      run: () => void assignmentTask.run(
        () => save({assigneeId: user.id, expectedAssigneeId: issue.assigneeId}), 'issues.assignedToMe',
      ),
    } : undefined);
  useProjectEvents(issue?.projectId, (event) => {
    if ('issueId' in event.payload) {
      if (event.payload.issueId === issue?.id) {
        if (event.type === 'issue.updated' || event.type === 'issue.deleted' || event.type === 'issue-ops.archived' ||
          event.type === 'issue-ops.restored' || event.type === 'issue-ops.moved') {
          entry.refresh();
          if (invalidatesIssuePresentation(event)) presentation.refresh();
        }
        if (event.type.startsWith('issue.') || event.type.startsWith('issue-extras.') || event.type.startsWith('worklog.')) {
          if (event.type === 'issue.updated') parent.refresh();
          refreshSections();
        }
      } else if (event.type === 'issue.created' || event.type === 'issue.updated' || event.type === 'issue.deleted') {
        if (issue && !issue.type.subtask && (event.type !== 'issue.updated' ||
          event.payload.fields.some((field) => ['originalEstimate','remainingEstimate','timeSpent','parentId','statusId','typeId','securityLevelId'].includes(field))))
          entry.refresh();
        parent.refresh();
        refreshSections();
      }
    }
    if (event.type === 'policies.classification.changed') refreshSections();
    if (event.type === 'screens.project.changed' || event.type.startsWith('customfields.')) presentation.refresh();
    if (event.type === 'releases.assignments.changed' || event.type === 'releases.changed' &&
      ['release', 'merge', 'delete', 'kanbanRelease'].includes(event.payload.operation)) {
      entry.refresh();
      refreshSections();
    }
    if (event.type === 'workflow.published' || event.type === 'issue-config.project.changed' ||
        event.type === 'components.changed' || event.type === 'categories.changed' || event.type === 'project.archived') resync();
  }, resync);
  const toolbar = (
    <div className="issue-card-bar">
      <nav className="issue-breadcrumb" aria-label={t('issues.details')}>
        {issue && !compact && (
          <>
            <Link to={path}>{t('issues.backToList')}</Link>
            <Icon name="chevron" />
          </>
        )}
        <code>{issue?.key ?? issueKey.toUpperCase()}</code>
      </nav>
      {compact && (
        <div className="issue-actions">
          <Link ref={fullPage} className="btn issue-small-button" to={issuePage(issueKey)} {...browseLink}>
            {t('issues.openPage')}<Icon name="arrow" />
          </Link>
          <button className="icon-btn" type="button" aria-label={t('issues.closePanel')} onClick={close}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
  if (entry.error || !issue) {
    return (
      <div className={compact ? 'issue-card issue-card-compact' : 'issue-card'}>
        {!compact && entry.error && (
          <HeaderContextSlot><ProjectBreadcrumbs issueKey={issueKey.toUpperCase()} /></HeaderContextSlot>
        )}
        {toolbar}
        {entry.error ? <Notice error={entry.error} /> : <Loading />}
        {!compact && entry.error && <p className="issue-missing-links">
          <Link to="/search">{t('issues.backToSearch')}</Link>
          {entry.error === 'NOT_FOUND' && user && !user.anonymous &&
            <Link to={'/request-access?' + new URLSearchParams({target: 'issue', reference: issueKey})}>
              {t('identity.requestAccess')}
            </Link>}
        </p>}
      </div>
    );
  }
  const actions = !demo && <IssueActions issue={issue}
    canRestore={project.data?.actions.includes('issue-ops.restore') === true && !project.data.archived}
    changed={updated => {
      refresh();
      changed?.(issue.id);
      if (updated.key !== issue.key) void nav(issuePage(updated.key));
    }}
    archived={() => {
      refresh();
      changed?.(issue.id);
      if (compact) close?.();
    }} />;
  return (
    <IssueArticle issue={issue} compact={compact}>
      {compact && toolbar}
      {!compact && project.data && (
        <HeaderContextSlot><ProjectBreadcrumbs project={project.data} issueKey={issue.key} /></HeaderContextSlot>
      )}
      {archived && <ProjectArchiveBanner />}
      <div className="issue-title-block" data-issue-flagged={isFlagged(issue) || undefined}>
        <IssueTitle issue={issue} save={save} compact={compact}
          editable={!issue.archivedAt && !!presentation.data && fieldOnScreen(presentation.data.edit, 'title')}/>
        {issue.archivedAt ? <><IssueExport issue={issue} />{actions}</> : <IssueControls issue={issue} version={version} onEdit={showEdit ? openEdit : undefined}
          refresh={refreshSections} refreshIssue={refresh} deleted={() => {
          changed?.(issue!.id);
          if (close) close();
          else void nav(path, {replace: true});
        }}>{!demo && <IssueExport issue={issue} />}{actions}</IssueControls>}
      </div>

      <IssueSourceAccess issue={issue} project={project.data ?? projectContext?.project} version={version} changed={refreshSections}/>
      <Notice error={assignmentTask.error} success={assignmentTask.success} />
      {editing && showEdit && (editing !== 'assign' || canAssign) && <EditIssue key={issue.id} issue={issue} screen={editScreen}
        parent={parent.data} assignmentOnly={editing === 'assign'} save={save} close={closeEditor}/>}
      {presentation.data ? <IssueDetails issue={issue} save={save} refresh={refresh} parent={parent.data}
        options={options.data} optionsError={options.error} members={members} parentError={parent.error}
        presentation={presentation.data} reloadPresentation={presentation.refresh} version={version}>
        {!demo && !issue.archivedAt && <PluginSlots slot="issue.glance" projectId={issue.projectId} issueId={issue.id} issueKey={issue.key}/>}
        <IssueChildren issue={issue} version={version} />
        {demo || issue.archivedAt
          ? <IssueLinks issue={issue} version={version} refresh={refreshSections} />
          : <IssueRelations issue={issue} version={version} refresh={refreshSections} />}
        {!demo && <IssueExtraPanels key={issue.id} issue={issue} version={version} refreshSections={refreshSections} refresh={refresh}/>}
        <IssueActivity issue={issue} version={version} refresh={refresh} commentHash={commentHash} />
      </IssueDetails> : presentation.error ? <Notice error={presentation.error}/> : <Loading/>}

    </IssueArticle>
  );
}

function restoreEditorOpener(opener:HTMLElement|null) {
  window.requestAnimationFrame(() => {if (opener?.isConnected) opener.focus();});
}

function IssueExtraPanels({issue, version, refreshSections, refresh}: {
  issue: Issue; version: number; refreshSections: () => void; refresh: () => void;
}) {
  return <>
    <IssueAttachments issue={issue} version={version} refresh={refreshSections} />
    {!issue.archivedAt && <PluginSlots slot="issue.panel" projectId={issue.projectId} issueId={issue.id} issueKey={issue.key}/>}
    <IssueFormsPanel issue={issue} refreshIssue={refresh}/>
  </>;
}

function IssueArticle({issue, compact, children}: {issue: Issue; compact?: boolean; children: ReactNode}) {
  const demo = useDemoMode();
  const article = <article className={compact ? 'issue-card issue-card-compact' : 'issue-card'}>{children}</article>;
  if (demo) return article;
  return <IssuePluginModules projectId={issue.projectId} issueId={issue.archivedAt ? undefined : issue.id}>
    <IssueLinkPreviewProvider key={issue.id} issue={issue}>{article}</IssueLinkPreviewProvider>
  </IssuePluginModules>;
}

function IssueControls({issue, version, refresh, refreshIssue, deleted, onEdit, children}: {
  issue: Issue;
  version: number;
  refresh: () => void;
  refreshIssue: () => void;
  deleted: () => void;
  onEdit?: () => void;
  children: ReactNode;
}) {
  const {t, number} = useText();
  const demo = useDemoMode();
  const [confirming, setConfirming] = useState(false);
  const [notifyOnDelete, setNotifyOnDelete] = useState(true);
  const path = issuePath(issue.key);
  const watch = useResource<IssueWatchState>(demo ? null : path + '/watchers');
  const watchingEnabled = useSiteFeature('watching');
  const task = useTask();
  const remove = useTask();
  // A committed issue event also refreshes this control for changes made in another tab.
  const {refresh: refreshWatch} = watch;
  const seenVersion = useRef(version);
  useEffect(() => {
    if (seenVersion.current === version) return;
    seenVersion.current = version;
    refreshWatch();
  }, [version, refreshWatch]);
  const canWatch = !issue.archived && watch.data && (watch.data.watching || watchingEnabled);
  const watchLabel = t(watch.data?.watching ? 'issues.unwatch' : 'issues.watch');
  const toggleWatch = () => {
    void task.run(async () => {
      await command<IssueWatchState>(path + '/watchers', watch.data?.watching ? 'DELETE' : 'PUT');
      refreshWatch();
      refresh();
    });
  };
  useKeyboardCommand(canWatch && !task.busy ? {
    id: 'watch-issue', label: watchLabel, group: 'issue', run: toggleWatch,
  } : undefined);
  const canDelete = !demo && issue.actions.includes('issue.delete');
  const openDelete = () => {setNotifyOnDelete(true); setConfirming(true);};
  useKeyboardCommand(canDelete ? {id: 'delete-issue', label: t('issues.deleteIssue'), group: 'issue', run: openDelete} : undefined);
  return (
    <div className="issue-controls">
      <div className="issue-actions">
        {onEdit && <button type="button" className="btn issue-small-button" onClick={onEdit}>{t('screens.editIssue')}</button>}
        {canWatch && watch.data && (
          <button
            className="btn issue-small-button" type="button" aria-pressed={watch.data.watching}
            disabled={task.busy}
            onClick={toggleWatch}
          >
            {watchLabel}
            <span className="issue-count" aria-label={t('issues.watchers')}>{number(watch.data.count)}</span>
          </button>
        )}
        {!demo && <>
          <IssueWatcherList issue={issue} version={version} refresh={refresh} />
          <IssueVote issue={issue} version={version} refresh={refresh} />
          <AiIssueAssistant key={issue.id} issue={issue} refresh={refresh} />
          <IssueFlagButton issue={issue} refresh={refreshIssue} />
          <IssueAgentAction issue={issue} />
          <PluginSlots slot="issue.action" projectId={issue.projectId} issueId={issue.id} issueKey={issue.key}/>
          <PluginSlots slot="issue.fullscreen" projectId={issue.projectId} issueId={issue.id} issueKey={issue.key}/>
        </>}
        {children}
        {canDelete && (
          <button className="btn issue-small-button issue-danger" type="button" onClick={openDelete}>
            {t('issues.deleteIssue')}
          </button>
        )}
      </div>
      <Notice error={task.error ?? watch.error} />
      {confirming && canDelete && (
        <IssueDialog title={t('issues.deleteIssue')} close={() => {if (!remove.busy) setConfirming(false);}}>
          <div className="issue-delete-body">
            <p>{t('issues.deleteConfirmation', {key: issue.key})}</p>
            {issue.actions.includes('bulk.silent') && (
              <label className="issue-delete-notify">
                <input type="checkbox" checked={notifyOnDelete} disabled={remove.busy}
                  onChange={event => setNotifyOnDelete(event.target.checked)} />
                {t('issues.notifyOnDelete')}
              </label>
            )}
            <Notice error={remove.error} />
            <div className="issue-actions issue-actions-end">
              <button type="button" className="btn" disabled={remove.busy} onClick={() => setConfirming(false)}>
                {t('issues.cancel')}
              </button>
              <button
                type="button" className="btn issue-delete-button" disabled={remove.busy}
                onClick={() => void remove.run(async () => {await command(notifyOnDelete ? path : path + '?notify=false','DELETE'); deleted();})}
              >{t('issues.delete')}</button>
            </div>
          </div>
        </IssueDialog>
      )}
    </div>
  );
}
