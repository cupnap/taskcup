import {RegionalTimestamp} from '../../ui/RegionalTimestamp';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { attachmentScanMarkSchema, retryableScanReasons, type AttachmentScanMark, type Issue, type IssueAttachment, type IssueAttachmentSettings } from '@taskcup/shared';
import { command, RequestError } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Notice } from '../../ui/components';
import { FilePicker } from '../../ui/FilePicker';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issuePath, uploadAttachment, useLiveIssuePages } from './api';
import { AttachmentPreview, attachmentPreviewKind, AttachmentSize } from './AttachmentPreview';
import { More } from './common';

const sorts = ['newest', 'oldest', 'name', 'size'] as const;
const layoutKey = 'taskcup.attachmentLayout';
const thumbnailRetry = [250, 650, 1500];

function savedLayout() {
  try {
    return localStorage.getItem(layoutKey) === 'strip' ? 'strip' : 'list';
  } catch {
    return 'list';
  }
}

function pasteFiles(data: DataTransfer | null) {
  if (!data) return [];
  if (data.files.length) return Array.from(data.files);
  return Array.from(data.items, item => item.getAsFile()).filter((file): file is File => file !== null);
}

function Thumbnail({attachment, path, enabled, kind}: {
  attachment: IssueAttachment; path: string; enabled: boolean; kind?: ReturnType<typeof attachmentPreviewKind>;
}) {
  const {t} = useText();
  const unavailable = kind === 'image' && enabled && attachment.thumbnailStatus === 'unavailable';
  const [attempt, setAttempt] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return <span className="issue-attachment-thumbnail"
    title={unavailable ? t('issues.attachmentThumbnailUnavailable') : undefined}>
    {unavailable && <span className="sr-only">{t('issues.attachmentThumbnailUnavailable')}</span>}
    {kind === 'image' && enabled && !unavailable && attempt <= thumbnailRetry.length ? <img
      key={attempt} src={'/api' + path + '/thumbnail'} alt={attachment.name} loading="lazy"
      onError={() => {
        const delay = thumbnailRetry[attempt];
        if (delay === undefined) setAttempt(attempt + 1);
        else timer.current = setTimeout(() => setAttempt(attempt + 1), delay);
      }}
    /> : <Icon name={kind === 'archive' ? 'archive' : kind === 'video' ? 'video' : kind === 'image' ? 'image' : 'file'}/>}
  </span>;
}

// Security scanning marks files it could not fully check; the reason is shown next to the file.
function scanMarks(issue: Issue): Readonly<Record<string, AttachmentScanMark>> {
  const raw = issue.extensions?.attachmentScans;
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([id, value]) => {
    const mark = attachmentScanMarkSchema.safeParse(value);
    return mark.success ? [[id, mark.data] as const] : [];
  }));
}

function AttachmentRow({attachment, path, version, settings, mark, canRetryScan, editable, busy, open, retryScan, remove}: {
  attachment: IssueAttachment; path: string; version: number; settings?: IssueAttachmentSettings;
  mark?: AttachmentScanMark; canRetryScan?: boolean; editable: boolean; busy: boolean;
  open: (attachment: IssueAttachment, opener: HTMLButtonElement) => void; retryScan: (id: string) => void; remove: (id: string) => void;
}) {
  const {t} = useText();
  const route = path + '/' + encodeURIComponent(attachment.id);
  const kind = attachmentPreviewKind(attachment.contentType, !!settings?.zipEnabled);
  const summary = <>
    <span className="issue-attachment-info">
      <span className="issue-attachment-name" dir="ltr">{attachment.name}</span>
      <span className="issue-attachment-meta issue-muted">
        <span><AttachmentSize size={attachment.size}/></span>
        <RegionalTimestamp value={attachment.createdAt} />
        {mark && <span className="issue-attachment-unscanned">
          {mark.pages ? t('security-detect.unscanned.pages',mark.pages) :
            t(`security-detect.unscanned.${mark.reason}`)}
        </span>}
      </span>
    </span>
    <Thumbnail key={version} attachment={attachment} path={route} enabled={settings?.thumbnails ?? false} kind={kind}/>
  </>;
  return <li key={attachment.id}>
    {kind ? <button className="issue-attachment-open" type="button" title={attachment.name}
      onClick={event => {
        open(attachment, event.currentTarget);
      }}>{summary}</button> :
      <a className="issue-attachment-open" title={attachment.name} href={'/api' + route}
        download={attachment.name}>{summary}</a>}
    <div className="issue-attachment-file-actions">
      {canRetryScan && mark?.reason && retryableScanReasons.includes(mark.reason) && <button className="icon-btn" type="button"
        aria-label={t('security-detect.retryAttachmentScan',{name:attachment.name})}
        title={t('security-detect.retryAttachmentScan',{name:attachment.name})}
        disabled={busy} onClick={()=>retryScan(attachment.id)}><Icon name="sync"/></button>}
      {kind && <a className="icon-btn" href={'/api' + route} download={attachment.name}
        aria-label={t('issues.attachmentDownloadFile', {name: attachment.name})} title={t('issues.attachmentDownload')}>
        <Icon name="download"/>
      </a>}
      {editable && <button className="icon-btn issue-attachment-remove" type="button"
        aria-label={t('issues.removeAttachment', {name: attachment.name})} title={t('issues.removeAttachment', {name: attachment.name})}
        disabled={busy} onClick={() => remove(attachment.id)}><Icon name="close"/></button>}
    </div>
  </li>;
}

export function IssueAttachments({issue, version, refresh}: {issue: Issue; version: number; refresh: () => void}) {
  const {t} = useText();
  const {user} = useSession();
  const headingId = useId();
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const path = issuePath(issue.key) + '/attachments';
  const marks = scanMarks(issue);
  const [sort, setSort] = useState<typeof sorts[number]>('newest');
  const [layout, setLayout] = useState<'list' | 'strip'>(savedLayout);
  const [open, setOpen] = useState<IssueAttachment>();
  const result = useLiveIssuePages<IssueAttachment>(path + '?sort=' + sort, version);
  const [previousCount, setPreviousCount] = useState(0);
  const hasItems = (result.loaded ? result.items.length : previousCount) > 0;
  useEffect(() => {
    if (result.loaded) setPreviousCount(result.items.length);
  }, [result.loaded, result.items.length]);
  const settings = useResource<IssueAttachmentSettings>('/attachments/settings');
  const task = useTask();
  const {run} = task;
  const editable = !issue.archived && issue.actions.includes('issue.attach');
  const canRetryScan = user?.actions?.includes('security-detect.manage');
  const uploadEnabled = editable && !!settings.data?.enabled;
  const limit = settings.data?.maxBytes;
  const openKind = open && attachmentPreviewKind(open.contentType, !!settings.data?.zipEnabled);

  function changeLayout(value: 'list' | 'strip') {
    setLayout(value);
    try { localStorage.setItem(layoutKey, value); } catch { /* Preferences remain available for this visit. */ }
  }

  const upload = useCallback((files: File[]) => {
    if (!files.length || pending.current || !uploadEnabled || limit === undefined) return;
    pending.current = true;
    void run(async () => {
      let firstError: RequestError | undefined;
      try {
        for (const file of files) {
          try {
            if (file.size > limit) throw new RequestError('PAYLOAD_TOO_LARGE', 413);
            await uploadAttachment(issue.key, file);
          } catch (error) {
            firstError ??= error instanceof RequestError ? error : new RequestError('UNKNOWN', 500);
            if (error instanceof RequestError && ['UNAUTHENTICATED', 'ATTACHMENTS_DISABLED'].includes(error.code)) break;
          }
        }
        if (firstError) throw firstError;
      } finally {
        pending.current = false;
        refresh();
      }
    });
  }, [uploadEnabled, limit, issue.key, run, refresh]);

  useEffect(() => {
    if (!uploadEnabled) return;
    const card = section.current?.closest('.issue-card');
    if (!card) return;
    function handlePaste(event: ClipboardEvent) {
      if (event.defaultPrevented || document.querySelector('dialog[open]') || pending.current) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.isContentEditable ||
          target.closest('input, textarea, select, [role="textbox"]')) return;
      if (target === document.body) {
        const visible = Array.from(document.querySelectorAll('.issue-card')).filter(node => node.getClientRects().length);
        if (visible.at(-1) !== card) return;
      } else if (!card?.contains(target)) return;
      const files = pasteFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      upload(files);
    }
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [upload, uploadEnabled]);

  function closePreview() {
    setOpen(undefined);
    requestAnimationFrame(() => {
      (trigger.current?.isConnected ? trigger.current : heading.current)?.focus({preventScroll: true});
    });
  }

  function remove(id: string) {
    if (pending.current) return;
    pending.current = true;
    void run(async () => {
      try {
        await command(path + '/' + encodeURIComponent(id), 'DELETE');
        heading.current?.focus({preventScroll: true});
        refresh();
      } finally {
        pending.current = false;
      }
    });
  }

  function retryScan(id:string) {
    void run(async()=>{
      await command('/admin/security-detect/attachment-scans/'+encodeURIComponent(id)+'/retry','POST');
      heading.current?.focus({preventScroll:true});
      refresh();
    },'security-detect.attachmentScanQueued');
  }

  return (
    <section className="issue-section issue-attachment-area" ref={section} aria-labelledby={headingId}>
      <header className="issue-section-head issue-attachment-head">
        <h3 id={headingId} tabIndex={-1} ref={heading}>{t('issues.attachments')}</h3>
        {hasItems && <div className="issue-attachment-controls">
          {settings.data?.zipEnabled && <a href={'/api' + path + '/download-all'} download className="btn issue-small-button">
            <Icon name="download"/>{t('issues.attachmentDownloadAll')}
          </a>}
          <select className="issue-attachment-sort" aria-label={t('issues.attachmentSort')} value={sort}
            onChange={event => setSort(sorts.find(value => value === event.target.value) ?? 'newest')}>
            {sorts.map(value => <option key={value} value={value}>{t(`issues.attachmentSort.${value}`)}</option>)}
          </select>
          <div role="group" className="issue-attachment-layout" aria-label={t('issues.attachmentLayout')}>
            <button className="icon-btn" type="button" aria-pressed={layout === 'list'} title={t('issues.attachmentList')}
              aria-label={t('issues.attachmentList')} onClick={() => changeLayout('list')}><Icon name="list"/></button>
            <button className="icon-btn" type="button" aria-pressed={layout === 'strip'} title={t('issues.attachmentStrip')}
              aria-label={t('issues.attachmentStrip')} onClick={() => changeLayout('strip')}><Icon name="board"/></button>
          </div>
        </div>}
      </header>
      {uploadEnabled && <FilePicker label={t('issues.addAttachment')} buttonLabel={t('issues.addAttachment')}
        dropLabel={t('issues.attachmentDropPaste')} multiple disabled={task.busy} onFiles={upload}/>}
      {editable && settings.data?.enabled === false && <p className="issue-muted">{t('issues.attachmentUploadsDisabled')}</p>}
      {task.error==='DLP_SCAN_NOT_RETRYABLE' || task.error==='DLP_DISABLED' ?
        <p className="notice error" role="alert">{t(task.error==='DLP_DISABLED' ?
          'security-detect.attachmentScanDisabled' : 'security-detect.attachmentScanNotRetryable')}</p> :
        <Notice error={result.error ?? task.error ?? settings.error} success={task.success}/>}
      {(!result.loaded && !result.error || task.busy) && <Loading/>}
      {result.loaded && !result.items.length && <p className="issue-muted">
        {t(uploadEnabled ? 'issues.attachmentEmptyEditable' : 'issues.noAttachments')}
      </p>}
      {result.items.length > 0 && (
        <ul className="issue-attachment-list" data-layout={layout}>
          {result.items.map(attachment => <AttachmentRow key={attachment.id} attachment={attachment} path={path}
            version={version} settings={settings.data} mark={marks[attachment.id]} canRetryScan={canRetryScan} editable={editable}
            busy={task.busy} retryScan={retryScan} remove={remove}
            open={(file, opener) => {trigger.current = opener; setOpen(file);}} />)}
        </ul>
      )}
      {result.hasMore && <More busy={result.busy} more={result.more}/>}
      {open && openKind && <AttachmentPreview attachment={open} path={path + '/' + encodeURIComponent(open.id)}
        kind={openKind} close={closePreview}/>}
    </section>
  );
}
