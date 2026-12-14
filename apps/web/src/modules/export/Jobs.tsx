import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import type {IssueExportJob} from '@taskcup/shared';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Loading, Notice, Title} from '../../ui/components';
import {codeOf, usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {deliverExport} from './download';
import {activeExport, jobEndpoint, jobsEndpoint, safeExportDownloadPath} from './job-paths';
import './style.css';

const labels: Record<IssueExportJob['format'], MessageKey> = {
  csv: 'export.jobCsv',
  'excel-csv': 'export.jobExcelCsv',
  xlsx: 'export.jobExcel',
  docx: 'export.word',
  xml: 'export.xml',
  json: 'export.json',
  rss: 'export.rss',
  'rss-comments': 'export.rssComments',
  html: 'export.html',
  'print-list': 'export.printList',
  'print-details': 'export.printDetails',
  pdf: 'export.pdfList',
  'pdf-details': 'export.pdfDetails',
};
const polling = {interval: 1200, firstDelay: 250, until: (job: IssueExportJob | undefined) => !!job && !activeExport(job)};

export function ExportJobsPage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('export.jobs');
  const [version, refresh] = useState(0);
  const list = usePages<IssueExportJob>(allowed ? jobsEndpoint : null, version);
  return <div className="export-jobs">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="export.jobs" /></HeaderContextSlot>
    <Title title={t('export.jobs')}>
      <Link to="/search" className="btn"><Icon name="search" />{t('export.backToSearch')}</Link>
    </Title>
    {!allowed ? <Notice error="FORBIDDEN" /> : <>
      {list.error && <div className="panel export-job-feedback">
        <Notice error={list.error} />
        <button type="button" className="btn" onClick={() => refresh(current => current + 1)}>{t('workspace.retry')}</button>
      </div>}
      {!list.loaded && list.busy && <Loading />}
      {list.loaded && !list.items.length && <EmptyState icon="download" title={t('export.noJobs')} hint={t('export.noJobsHint')} />}
      {list.items.length > 0 && <ul className="export-job-list">
        {list.items.map(job => <ExportJobRow key={job.id} initial={job} />)}
      </ul>}
      {list.hasMore && <button type="button" className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </>}
  </div>;
}

function ExportJobRow({initial}: {initial: IssueExportJob}) {
  const {t, date, number} = useText();
  const path = jobEndpoint(initial.id);
  const [latest, setLatest] = useState(initial);
  const [updated, setUpdated] = useState<IssueExportJob>();
  const resource = useResource<IssueExportJob>(activeExport(initial) && !updated ? path : null, polling);
  useEffect(() => {
    if (resource.data) setLatest(resource.data);
  }, [resource.data]);
  const job = updated ?? resource.data ?? latest;
  const active = activeExport(job);
  const task = useTask();
  const statusRef = useRef<HTMLSpanElement>(null);
  const expiry = job.expiresAt ? Date.parse(job.expiresAt) : 0;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!expiry) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiry]);
  const needsNewExport = job.errorCode === 'EXPORT_ACCESS_CHANGED';
  const download = !needsNewExport && !expired && expiry > Date.now() ? safeExportDownloadPath(job.downloadUrl) : null;
  const state = needsNewExport ? 'access-changed' : job.state === 'completed' && !download ? 'expired' : job.state;
  const status: MessageKey = state === 'access-changed' ? 'export.jobNeedsNewExport'
    : state === 'expired' ? 'export.jobExpired' : `export.jobState.${state}`;
  const label = t(labels[job.format]);

  async function downloadFile(url: string) {
    try {
      await deliverExport(url, job.format, {attachment: true});
    } catch (error) {
      if (codeOf(error) === 'EXPORT_ACCESS_CHANGED') {
        setUpdated({...job, state: 'failed', errorCode: 'EXPORT_ACCESS_CHANGED', expiresAt: null, downloadUrl: null});
        statusRef.current?.focus();
      }
      throw error;
    }
  }

  async function removeFileOrCancel() {
    setUpdated(await command<IssueExportJob>(path, 'DELETE'));
    statusRef.current?.focus();
  }

  return <li className="export-job">
    <div className="export-job-main">
      <div className="export-job-heading">
        <h2>{label}</h2>
        <span role="status" ref={statusRef} tabIndex={-1} className="export-job-state" data-state={state}>
          {t(status)}
        </span>
      </div>
      <time dateTime={job.createdAt}>{date(job.createdAt)}</time>
      {active && <div className="export-job-progress">
        <progress aria-label={t('export.progressLabel')} max={job.total || 1}
          value={job.total ? job.processed : undefined} />
        <span>{job.total === null ? t('export.jobCounting') : t('export.jobProgress', {
          total: number(job.total), processed: number(job.processed),
        })}</span>
      </div>}
      {download && job.expiresAt && <p className="export-job-expiry">
        {t('export.jobExpiry', {date: date(job.expiresAt)})}
      </p>}
      <Notice error={task.error ?? resource.error ?? (job.state === 'failed' ? job.errorCode ?? 'EXPORT_JOB_FAILED' : undefined)} />
    </div>
    <div className="export-job-actions">
      {download && <a className="btn" href={download} download aria-disabled={task.busy || undefined} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        if (!task.busy) void task.run(() => downloadFile(download));
      }}><Icon name="download" />{t('export.downloadJob')}</a>}
      {(active || download) && <button type="button" className="btn" disabled={task.busy}
        onClick={() => void task.run(removeFileOrCancel)}>{t(active ? 'export.cancelJob' : 'export.deleteJobFile')}</button>}
    </div>
  </li>;
}
