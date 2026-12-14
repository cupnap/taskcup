import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import Markdown from 'react-markdown';
import {
  mentionKey, mentionRanges, type EditorRenderer, type IssueMention, type IssuePriority, type IssueSearchResult, type IssueStatus, type IssueType, type RichDocument,
} from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { RichView, type ViewMedia } from '../../ui/editor';
import { Icon } from '../../ui/icon';
import { issueConfigIcon } from '../issue-config/icons';
import { teamPath } from '../teams/paths';
import { issuePage, useIssueSearch } from './api';
import './dialog.css';

export function IssueMarkdown({text, mentions}: {text: string; mentions?: IssueMention[]}) {
  const {t} = useText();
  const ranges = mentionRanges(text);
  if (!ranges.length) return <div className="issue-markdown"><Markdown>{text}</Markdown></div>;

  const labels = new Map(mentions?.map(mention => [mentionKey(mention),mention]));
  const positions = new Map<number, {name:string; href?:string}>();
  let markdown = '';
  let previousEnd = 0;
  for (const range of ranges) {
    const {id,kind,start,end} = range;
    markdown += text.slice(previousEnd, start);
    const mention = labels.get(mentionKey(range));
    const name = mention?.name ?? t(kind === 'team' ? 'issues.mention.unavailableTeam' : 'issues.mention.unavailable');
    positions.set(markdown.length,{name,href:mention?.kind === 'team' ? teamPath(id) : undefined});
    markdown += '[@](#mention)';
    previousEnd = end;
  }
  markdown += text.slice(previousEnd);
  return (
    <div className="issue-markdown">
      <Markdown components={{a: ({node, ...props}) => {
        const start = node?.position?.start.offset;
        const mention = start === undefined ? undefined : positions.get(start);
        if (!mention || props.href !== '#mention') return <a {...props} />;
        const label = t('issues.mention.label',{name:mention.name});
        return mention.href
          ? <Link to={mention.href} className="issue-mention">{label}</Link>
          : <span className="issue-mention">{label}</span>;
      }}}>{markdown}</Markdown>
    </div>
  );
}

export function IssueText({renderer, text, document, mentions, media, onToggleTask}: {
  renderer: EditorRenderer;
  text: string;
  document: RichDocument;
  mentions?: IssueMention[];
  media?: (id: string) => ViewMedia | undefined;
  onToggleTask?: (localId: string, state: 'TODO' | 'DONE') => Promise<void>;
}) {
  if (renderer === 'plain') return <div className="issue-markdown rt-plain">{text}</div>;
  const people = new Map(mentions?.map((mention) => [mentionKey(mention), mention]));
  return <RichView document={document} mentionName={(key) => people.get(key)?.name} media={media} onToggleTask={onToggleTask} />;
}

function statusTextColor(color: string) {
  function linearChannel(start: number) {
    const channel = parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }
  const luminance = 0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5);
  return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05) ? '#000' : '#fff';
}

export function IssueStatusPill({status}: {status: IssueStatus}) {
  const style = status.color ? {backgroundColor: status.color, color: statusTextColor(status.color)} : undefined;
  return <span className="issue-status" data-category={status.category} style={style}>{status.name}</span>;
}

export function IssueTypeBadge({type}: {type: IssueType}) {
  const kind = type.epic ? 'epic' : type.subtask ? 'subtask' :
    type.name === 'История' || type.name === 'Story' ? 'story' :
    type.name === 'Баг' || type.name === 'Bug' ? 'bug' : 'task';
  const icons = {epic: 'bolt', story: 'bookmark', task: 'checkSquare', bug: 'bug', subtask: 'copy'} as const;
  return <span className="issue-type" data-type={kind}><Icon name={issueConfigIcon(type.icon, icons[kind])} />{type.name}</span>;
}

export function IssuePriorityBadge({priority}: {priority: IssuePriority}) {
  const {icon, color} = priority;
  const style = color ? {backgroundColor: color, color: statusTextColor(color)} : undefined;
  return <span className="issue-priority" data-level={color ? undefined : priority.position}>
    {(icon || color) && <span className="issue-priority-icon" style={style} aria-hidden="true">
      {icon && <Icon name={issueConfigIcon(icon, 'bolt')} />}
    </span>}
    {priority.name}
  </span>;
}

export function IssueReference({issue}: {issue: IssueSearchResult}) {
  return (
    <Link to={issuePage(issue.key)} className="issue-reference">
      <code>{issue.key}</code><span>{issue.title}</span>
    </Link>
  );
}

export function IssueDialog({title, close, children, className}: {
  title: string;
  close: () => void;
  children: ReactNode;
  className?: string;
}) {
  const {t} = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    node?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => node?.close();
  }, []);
  return (
    <dialog
      className={className ? 'issue-dialog ' + className : 'issue-dialog'}
      ref={dialog}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="issue-dialog-body">
        <header>
          <h2 id={id}>{title}</h2>
          <button type="button" className="icon-btn" aria-label={t('issues.close')} onClick={close}>
            <Icon name="close" />
          </button>
        </header>
        <div className="issue-dialog-content">{children}</div>
      </div>
    </dialog>
  );
}

export function IssuePicker({label, value, onChange, projectId, excludedId, hierarchyLevel, hideLabel}: {
  label: string; value: IssueSearchResult | null; onChange: (value: IssueSearchResult | null) => void;
  projectId?: string; excludedId?: string; hierarchyLevel?: number; hideLabel?: boolean;
}) {
  const {t} = useText();
  const [query, setQuery] = useState('');
  const results = useIssueSearch(query, projectId, hierarchyLevel);
  const items = results.items.filter(item => item.id !== excludedId);
  if (value)
    return (
      <div className="issue-picker-current">
        <span className={hideLabel ? 'sr-only' : undefined}>{label}</span>
        <div className="issue-actions">
          <span><code>{value.key}</code> {value.title}</span>
          <button type="button" className="text-btn" onClick={() => onChange(null)}>{t('issues.remove')}</button>
        </div>
      </div>
    );
  const input = (
    <input
      aria-label={hideLabel ? label : undefined}
      value={query}
      maxLength={254}
      type="search"
      onChange={(event) => setQuery(event.target.value)}
      placeholder={t(projectId ? 'issues.searchProjectHint' : 'issues.searchHint')}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && query.trim()) {
          event.preventDefault();
          if (items.length === 1) {
            onChange(items[0]!);
            setQuery('');
          }
        }
      }}
    />
  );
  return (
    <div className="issue-picker">
      {hideLabel ? <div className="field">{input}</div> : <Field label={label}>{input}</Field>}
      {query.trim() && (
        <>
          <Notice error={results.error} />
          {items.length > 0 && (
            <ul className="issue-picker-results">
              {items.map((item) => (
                <li key={item.id}>
                  <button type="button" onClick={() => {
                    onChange(item);
                    setQuery('');
                  }}>
                    <code>{item.key}</code> <span>{item.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {results.loaded && !items.length && <p className="issue-muted">{t('issues.noMatches')}</p>}
          {!results.loaded && !results.error && <Loading />}
          {results.hasMore && <More busy={results.busy} more={results.more} />}
        </>
      )}
    </div>
  );
}

export function More({busy, more}: {busy: boolean; more: () => void}) {
  const {t} = useText();
  return <button type="button" className="text-btn" disabled={busy} onClick={more}>{t('workspace.more')}</button>;
}

export function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest('input,textarea,select,[contenteditable],[role="textbox"]');
}
