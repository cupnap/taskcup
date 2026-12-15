import { useEffect, useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import type { Project, ReleaseIssue, ReleaseVersion, VersionTransfer } from '@taskcup/shared';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { EmptyState, Loading, Notice } from '../../ui/components';
import { usePages, useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { ReleaseReadiness } from '../devops/ReleaseReadiness';
import { issuePage } from '../issues/api';
import { More } from '../issues/common';
import { Approvals } from './Approvals';
import { useReleaseUpdates } from './live';
import { ReleaseNotes } from './ReleaseNotes';
import { VersionTransferProgress } from './TransferProgress';
import { projectReleasesPath, projectVersionsPath } from './VersionPicker';
import { VersionDialog } from './VersionDialog';
import { Overdue, VersionActions, VersionDate, VersionProgress, VersionStatus, type VersionAction } from './version-ui';

export function ReleaseDetail() {
  const {versionId} = useParams();
  const {project} = useOutletContext<{project: Project}>();
  return versionId && <VersionDetail key={project.id + '/' + versionId} project={project} versionId={versionId} />;
}

function VersionDetail({project, versionId}: {project: Project; versionId: string}) {
  const {t} = useText();
  const navigate = useNavigate();
  const endpoint = projectVersionsPath(project.id) + '/' + versionId;
  const list = projectReleasesPath(project.id);
  const version = useResource<ReleaseVersion>(endpoint);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<VersionAction>();
  const [notes, showNotes] = useState(false);
  const [saved, setSaved] = useState(false);
  const [transfer, setTransfer] = useState<{job: VersionTransfer; removesVersion: boolean}>();
  const [finishedTransfer, setFinishedTransfer] = useState<string>();
  const refresh = () => {
    version.refresh();
    setRevision(n => n + 1);
  };
  useReleaseUpdates(project.id, refresh);
  const issues = usePages<ReleaseIssue>(version.data ? endpoint + '/issues' : null, revision);
  const row = version.data;
  const demo = useDemoMode();
  const canManage = !demo && project.actions.includes('releases.manage');
  const canReadTransfers = !demo && (project.readActions ?? project.actions).includes('releases.manage');
  const trackedId = transfer?.job.transferId ?? row?.transferId;
  const inTransfer = trackedId && trackedId !== finishedTransfer;
  const removedAfterTransfer = !!finishedTransfer && version.error === 'NOT_FOUND';
  useEffect(() => {
    if (removedAfterTransfer) void navigate(list, {replace: true});
  }, [list, navigate, removedAfterTransfer]);
  return (
    <section className="releases-page">
      <Link to={list} className="release-back"><Icon name="chevron" />{t('releases.back')}</Link>
      <Notice error={removedAfterTransfer || transfer?.removesVersion && version.error === 'NOT_FOUND' ? undefined : version.error} />
      {canReadTransfers && inTransfer && (
        <VersionTransferProgress key={trackedId} projectId={project.id} transferId={trackedId} focus={!!transfer}
          canRetry={canManage} completed={() => {
            if (transfer?.removesVersion) {
              void navigate(list, {replace: true});
              return;
            }
            setFinishedTransfer(trackedId);
            setTransfer(undefined);
            setSaved(true);
            refresh();
          }} />
      )}
      {!row && !version.error && <Loading />}
      {row && (
        <>
          <header className="releases-heading">
            <div className="release-detail-heading">
              <h1>{row.name}</h1><VersionStatus version={row} /><Overdue version={row} />
            </div>
            <div className="button-row">
              <button type="button" className="btn" onClick={() => showNotes(true)}><Icon name="book" />{t('releases.notes')}</button>
              {canManage && !inTransfer && <VersionActions version={row} highlightRelease choose={action => {
                setSaved(false);
                setEditor(action);
              }} />}
            </div>
          </header>
          <Notice success={saved ? 'releases.saved' : undefined} />
          <div className="release-summary">
            <div className="release-panel">
              <h2>{t('releases.progress')}</h2>
              <VersionProgress progress={row.progress} detailed />
              <dl className="release-dates">
                <div><dt>{t('releases.startDate')}</dt><dd><VersionDate value={row.startDate} /></dd></div>
                <div><dt>{t('releases.releaseDate')}</dt><dd><VersionDate value={row.releaseDate} /></dd></div>
              </dl>
              {row.description && <p className="release-description">{row.description}</p>}
            </div>
            <Approvals project={project} version={row} endpoint={endpoint} />
          </div>
          {!demo && <ReleaseReadiness project={project} versionId={versionId} revision={revision}/>}
          <section className="release-issues">
            <h2>{t('releases.releaseIssues')}</h2>
            <Notice error={issues.error} />
            {!issues.loaded && !issues.error && <Loading />}
            {issues.loaded && !issues.items.length && (
              <EmptyState icon="list" title={t('releases.noIssues')} hint={t('releases.releaseIssuesEmpty')} />
            )}
            {issues.items.length > 0 && <ReleaseIssueTable issues={issues.items} />}
            {issues.hasMore && <More busy={issues.busy} more={issues.more} />}
          </section>
          {editor && <VersionDialog projectId={project.id} request={{action: editor, version: row}}
            close={() => setEditor(undefined)} saved={() => {
              setEditor(undefined);
              setSaved(true);
              refresh();
            }} queued={job => {
              setEditor(undefined);
              setTransfer({job, removesVersion: editor === 'delete' || editor === 'merge'});
            }} />}
          {notes && <ReleaseNotes endpoint={endpoint} projectId={project.id} versionId={versionId} close={() => showNotes(false)} />}
        </>
      )}
    </section>
  );
}

function ReleaseIssueTable({issues}: {issues: ReleaseIssue[]}) {
  const {t, number} = useText();
  const hasDevelopment = issues.some(issue => issue.openPullRequests !== null);
  return (
    <table role="table" className="release-table release-issue-table" aria-label={t('releases.releaseIssues')}>
      <thead><tr>
        <th scope="col">{t('issues.field.title')}</th>
        <th scope="col">{t('issues.field.type')}</th>
        <th scope="col">{t('issues.field.status')}</th>
        {hasDevelopment && <th scope="col">{t('releases.warning')}</th>}
      </tr></thead>
      <tbody role="rowgroup">
        {issues.map(issue => (
          <tr role="row" key={issue.id}>
            <th scope="row"><Link to={issuePage(issue.key)} className="issue-reference">
              <code>{issue.key}</code><span>{issue.title}</span>
            </Link></th>
            <td>{issue.type.name}</td>
            <td><span className="issue-status" data-category={issue.status.category}>{issue.status.name}</span></td>
            {hasDevelopment && <td>{issue.openPullRequests ? (
              <span className="release-warning"><Icon name="info" />
                {t('releases.openPullRequests', {count: number(issue.openPullRequests)})}
              </span>
            ) : <span className="muted">{t('issues.none')}</span>}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
