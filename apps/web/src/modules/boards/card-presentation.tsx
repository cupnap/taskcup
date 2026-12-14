import {useEffect, useId, useRef, useState, type KeyboardEvent} from 'react';
import {Link} from 'react-router-dom';
import {
  boardCoverUpdateSchema, type Board, type BoardCardField, type BoardCover, type BoardIssue,
  type BoardIssueDetail, type Issue, type IssueAttachment, type WorklogSettings,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueActivity} from '../issues/Activity';
import {IssueAttachments} from '../issues/Attachments';
import {attachmentPreviewKind} from '../issues/AttachmentPreview';
import {attachmentUrl, issuePage, issuePath, patchIssue, useLiveIssuePages} from '../issues/api';
import {IssueDescription} from '../issues/Fields';
import {More} from '../issues/common';
import {formatShortDuration, useWorklogDuration, useWorklogSettings} from '../worklog/presentation';
import {boardPath, useBoardResource} from './api';
import './card-presentation.css';

const fieldMessages = new Map<string, MessageKey>([
  ['title', 'issues.field.title'], ['status', 'issues.field.status'], ['type', 'issues.field.type'],
  ['priority', 'issues.field.priority'], ['assignee', 'issues.field.assignee'], ['reporter', 'issues.field.author'],
  ['labels', 'issues.field.labels'], ['storyPoints', 'boards.storyPoints'],
  ['originalEstimate', 'worklog.originalEstimate'], ['remainingEstimate', 'worklog.remainingEstimate'],
  ['dueDate', 'issues.field.dueDate'], ['createdAt', 'issues.field.createdAt'], ['updatedAt', 'issues.field.updatedAt'],
  ['resolution', 'boards.presentation.resolution'], ['components', 'components.field'], ['fixVersions', 'releases.fixVersions'],
]);
export const boardFieldMessage = (id: string) => fieldMessages.get(id);

const isEstimate = (id: string) => id === 'originalEstimate' || id === 'remainingEstimate';

export function BoardCardFields({fields, worklogSettings}: {fields?: BoardCardField[]; worklogSettings?: WorklogSettings}) {
  const {t, locale, date, dateOnly, number} = useText();
  const formatDuration = useWorklogDuration(worklogSettings);
  if (!fields?.length) return null;
  function format(field: BoardCardField) {
    const {id, value} = field;
    if (value == null || value === '' || Array.isArray(value) && !value.length) return '—';
    if (Array.isArray(value)) return new Intl.ListFormat(locale).format(value);
    if (typeof value === 'boolean') return t(value ? 'boards.presentation.yes' : 'boards.presentation.no');
    if (typeof value === 'number')
      return isEstimate(id) ? worklogSettings ? formatDuration(value) : formatShortDuration(value, locale) : number(value);
    if (id === 'dueDate' || field.format === 'day') return dateOnly(value);
    if (id === 'updatedAt' || id === 'createdAt' || field.format === 'time') return date(value);
    return value;
  }
  return <dl className="board-extra-fields">
    {fields.map(field => {
      const message = boardFieldMessage(field.id);
      const label = field.name ?? (message && t(message));
      if (label === undefined) return null;
      const value = format(field);
      return <div key={field.id}><dt>{label}</dt><dd title={value}>{value}</dd></div>;
    })}
  </dl>;
}

export function BoardCardCover({issue}: {issue: Pick<BoardIssue, 'key' | 'cover'>}) {
  return issue.cover && <CoverImage key={issue.cover.attachmentId} cover={issue.cover} issueKey={issue.key} />;
}

function CoverImage({cover, issueKey}: {cover: BoardCover; issueKey: string}) {
  const {t} = useText();
  const [variant, setVariant] = useState<'thumbnail' | 'preview' | 'failed'>('thumbnail');
  if (variant === 'failed') return <div className="board-cover-placeholder"><Icon name="image" />
    <span>{t('boards.presentation.coverUnavailable')}</span>
  </div>;
  return <img className="board-cover-image" alt={cover.name} loading="lazy" decoding="async" draggable={false}
    src={attachmentUrl(issueKey, cover.attachmentId) + '/' + variant}
    onError={() => setVariant(variant === 'thumbnail' ? 'preview' : 'failed')} />;
}

type DetailTab = BoardIssueDetail['tabs'][number];
const tabLabels: Record<DetailTab, MessageKey> = {
  description: 'issues.field.description', attachments: 'boards.presentation.attachmentTab', activity: 'issues.activity',
};

export function BoardIssuePanel({board, issue, revision, close, refresh, canEdit}: {
  board: Board; issue: BoardIssue; revision: number; close: () => void; refresh: () => void; canEdit: boolean;
}) {
  const {t, direction} = useText();
  const closeButton = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const [localRevision, update] = useState(0);
  const [tab, choose] = useState<DetailTab>();
  const path = boardPath(board.id) + '/cards/' + encodeURIComponent(issue.id);
  const version = revision + localRevision;
  const detail = useBoardResource<BoardIssueDetail>(path + '/detail', version);
  const card = useBoardResource<Issue>(detail.data && detail.data.tabs.length ? issuePath(issue.key) : null, version);
  const {data: settings} = useWorklogSettings(detail.data?.fields.some(({id}) => isEstimate(id)) ?? false);
  const value = detail.data;
  const tabs = value?.tabs ?? [];
  const selected = tab && tabs.includes(tab) ? tab : tabs[0];
  const inaccessible = detail.error === 'NOT_FOUND' || detail.error === 'FORBIDDEN';

  useEffect(() => {
    const opener = document.activeElement;
    closeButton.current?.focus();
    return () => {if (opener instanceof HTMLElement && opener.isConnected) opener.focus();};
  }, []);

  function reload() {
    update(value => value + 1);
    refresh();
  }

  function changeTab(event: KeyboardEvent<HTMLDivElement>) {
    const index = selected ? tabs.indexOf(selected) : -1;
    const forward = direction === 'rtl' ? -1 : 1;
    const step = event.key === 'ArrowRight' ? forward : event.key === 'ArrowLeft' ? -forward : 0;
    const next = step ? (index + step + tabs.length) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0 || !tabs[next]) return;
    event.preventDefault();
    choose(tabs[next]);
    event.currentTarget.querySelectorAll('button')[next]?.focus();
  }

  return <aside className="board-issue-panel" aria-labelledby={headingId} onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !(event.target as HTMLElement).closest('dialog')) {
      event.stopPropagation();
      close();
    }
  }}>
    <header className="board-issue-panel-heading">
      {inaccessible ? <h2 id={headingId}>{t('issues.details')}</h2>
        : <div><Link dir="ltr" to={issuePage(issue.key)}>{issue.key}</Link><h2 id={headingId}>{issue.title}</h2></div>}
      <button ref={closeButton} className="icon-btn" type="button" onClick={close} aria-label={t('workspace.close')}>
        <Icon name="close" />
      </button>
    </header>
    <Notice error={detail.error} />
    {!value && !detail.error && <Loading />}
    {value && <>
      <BoardCardCover issue={{key: issue.key, cover: value.cover}} />
      <BoardCardFields fields={value.fields} worklogSettings={settings} />
      {!value.fields.length && !tabs.length && !value.cover && <p className="issue-muted">{t('boards.presentation.emptyFields')}</p>}
      {board.kind === 'business' && canEdit && <CoverPicker path={path} issueKey={issue.key}
        current={value.cover?.attachmentId} revision={version} refresh={reload} />}
      {!!tabs.length && <div className="board-issue-panel-tabs" role="tablist" aria-label={t('issues.details')} onKeyDown={changeTab}>
        {tabs.map(name => <button key={name} type="button" role="tab" id={headingId + '-tab-' + name}
          aria-selected={selected === name} tabIndex={selected === name ? 0 : -1}
          aria-controls={headingId + '-panel'} onClick={() => choose(name)}>{t(tabLabels[name])}</button>)}
      </div>}
      {selected && <div className="board-issue-panel-tab" role="tabpanel" tabIndex={0}
        id={headingId + '-panel'} aria-labelledby={headingId + '-tab-' + selected}>
        <Notice error={card.error} />
        {!card.data && !card.error && <Loading />}
        {card.data && selected === 'description' && <IssueDescription issue={card.data} version={version}
          refresh={reload} save={async patch => {await patchIssue(issue.key, patch); reload();}} />}
        {card.data && selected === 'attachments' && <IssueAttachments issue={card.data} version={version} refresh={reload} />}
        {card.data && selected === 'activity' && <IssueActivity issue={card.data} version={version} refresh={reload} />}
      </div>}
    </>}
  </aside>;
}

function CoverPicker({path, issueKey, current, revision, refresh}: {
  path: string; issueKey: string; current?: string; revision: number; refresh: () => void;
}) {
  const {t} = useText();
  const [choice, setChoice] = useState<string>();
  const attachments = useLiveIssuePages<IssueAttachment>(issuePath(issueKey) + '/attachments', revision);
  const task = useTask();
  const images = attachments.items.filter(item => attachmentPreviewKind(item.contentType, false) === 'image');
  const selected = choice ?? current ?? '';
  const selectedName = images.find(item => item.id === selected)?.name;
  return <form className="board-cover-picker" onSubmit={event => {
    event.preventDefault();
    void task.run(async () => {
      await send<{cover: BoardCover | null}>(path + '/cover', 'PUT', boardCoverUpdateSchema, {attachmentId: selected || null});
      setChoice(undefined);
      refresh();
    });
  }}>
    <Notice error={task.error ?? attachments.error} />
    {attachments.loaded && !images.length && !attachments.hasMore && !current && <p className="issue-muted">
      {t('boards.presentation.noImages')}
    </p>}
    <Field label={t('boards.presentation.cover')}>
      <select value={selected} title={selectedName} disabled={task.busy || !attachments.loaded} onChange={event => setChoice(event.target.value)}>
        <option value="">{t('boards.presentation.noCover')}</option>
        {current && !images.some(image => image.id === current) &&
          <option value={current} hidden>{t('boards.presentation.chooseCover')}</option>}
        {images.map(image => <option key={image.id} value={image.id}>{image.name}</option>)}
      </select>
    </Field>
    <button className="btn" type="submit" disabled={task.busy || selected === (current ?? '')}>{t('issues.save')}</button>
    {attachments.hasMore && <More busy={attachments.busy} more={attachments.more} />}
  </form>;
}
