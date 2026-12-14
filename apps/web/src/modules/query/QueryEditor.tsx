import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useText } from '../../i18n';
import { useResource } from '../../ui/hooks';
import { Notice } from '../../ui/components';
import { useDelayed } from '../issues/api';
import { completion, lex } from './editor';

type MetadataField = {
  name: string; operators: string[]; kind?: string; quoted?: boolean; label?: string; columnDate?: 'day' | 'time';
  columnProject?: string; functions?: string[]; completionFunctions?: {template: string; operators: string[]}[];
};
export type QueryMetadata = { fields: MetadataField[]; functions: string[] };
type ValueSuggestion = { label: string; value: string };
type Suggestions = { values: string[]; options?: ValueSuggestion[] };
type Option = { label: string; insert: string; caret?: number; description?: string };
export type QueryProblem = { message: string; line?: number; column?: number; offset?: number };
const dates = new Set(['created', 'updated', 'resolved', 'due', 'statuscategorychangeddate', 'startdate', 'start date']);
const timeQualifier = (slot: ReturnType<typeof completion>) =>
  slot.qualifier !== undefined && ['AFTER', 'BEFORE', 'ON', 'DURING'].includes(slot.qualifier);
function activeField(meta: QueryMetadata | undefined, slot: ReturnType<typeof completion>) {
  const matching = meta?.fields.filter(({ name }) => name.toLowerCase() === slot.field?.toLowerCase());
  return (slot.quoted && matching?.find((field) => field.quoted)) || matching?.find((field) => !field.quoted);
}
function options(
  source: string,
  slot: ReturnType<typeof completion>,
  meta: QueryMetadata | undefined,
  suggestions?: Suggestions,
): Option[] {
  if (!meta) return [];
  const named = (labels: string[]) => labels.map((label) => ({ label, insert: label }));
  const name = slot.field?.toLowerCase() ?? '';
  const field = activeField(meta, slot);
  let choices: Option[];
  switch (slot.kind) {
    case 'field':
    case 'sort':
      choices = meta.fields.map(({ name, quoted, label }) => ({
        label: name,
        description: label,
        insert: !quoted && (/^cf\[[a-f\d-]+\]$/i.test(name) ||
          (/^[\p{L}\p{N}_@.:-]+$/u.test(name) && !keyword.test(name))) ? name : JSON.stringify(name),
      }));
      break;
    case 'join':
      choices = named(['AND', 'OR', 'ORDER BY']);
      break;
    case 'time':
      choices = named([
        'AFTER', 'BEFORE', 'ON', 'DURING', 'BY',
        ...(slot.operator === 'CHANGED' && ['status', 'resolution'].includes(name) ? ['FROM', 'TO'] : []),
        'AND', 'OR', 'ORDER BY',
      ]);
      break;
    case 'direction':
      choices = named(['ASC', 'DESC']);
      break;
    case 'operator': {
      const partial = /\b(IS NOT|IS|NOT)\s+$/i.exec(source.slice(0, slot.start))?.[1]?.toUpperCase();
      const operators = field?.operators ?? [];
      choices = named(
        partial
          ? operators.filter((op) => op.startsWith(partial + ' ')).map((op) => op.slice(partial.length + 1))
          : operators,
      );
      break;
    }
    case 'value': {
      const functions = meta.functions.filter((fn) => {
        if (slot.qualifier === 'BY') return /^currentUser\(/i.test(fn);
        if (field?.kind === 'date' || dates.has(name) || timeQualifier(slot))
          return /^(?:now|startOf|endOf|currentLogin|lastLogin)/i.test(fn);
        if (name === 'issue') return /^(issuesWithRemoteLinksByGlobalId|votedIssues|watchedIssues)\(/i.test(fn);
        if (['assignee', 'reporter', 'watcher', 'voter', 'creator'].includes(name) || field?.kind === 'user')
          return /^currentUser\(/i.test(fn) || (/^membersOf\(/i.test(fn) && (slot.operator === 'IN' || slot.operator === 'NOT IN'));
        return name === 'sprint' && /Sprints/i.test(fn);
      });
      const values = suggestions?.options ?? suggestions?.values.map((label) => ({ label, value: label })) ?? [];
      const setFunctions = /\bIN\s*(?:\([^)]*)?$/i.test(source.slice(0, slot.start)) ? field?.functions ?? [] : [];
      const fieldFunctions = field?.completionFunctions?.filter(({operators}) =>
        slot.operator && operators.includes(slot.operator),
      ).map(({template}) => ({
        label: template, insert: template,
        caret: template.includes('""') ? template.indexOf('""') + 1 : undefined,
      })) ?? [];
      choices = [...values.map(({label, value}) => ({label, insert: JSON.stringify(value)})), ...named([...functions, ...setFunctions]), ...fieldFunctions];
      break;
    }
  }
  return [...new Map(choices.filter(option =>
    option.label.toLocaleLowerCase().startsWith(slot.prefix.toLocaleLowerCase()),
  ).map(option => [option.insert, option])).values()];
}

const keyword = /^(AND|OR|NOT|IS|EMPTY|IN|WAS|CHANGED|AFTER|BEFORE|DURING|ON|BY|FROM|TO|ORDER|ASC|DESC|NULLS|FIRST|LAST)$/i;
export function QueryEditor({
  value,
  change,
  run,
  problem,
  actions,
  required,
  maxLength,
  metadata,
  focusRequest,
}: {
  value: string;
  change: (s: string) => void;
  run: () => void;
  problem?: QueryProblem;
  actions?: ReactNode;
  required?: boolean;
  maxLength?: number;
  metadata?: {data?: QueryMetadata; error?: string};
  focusRequest?: number;
}) {
  const {t, lookup: translate} = useText();
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const completionCaret = useRef<number | undefined>(undefined);
  const backdrop = useRef<HTMLPreElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [cursor, setCursor] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [selected, select] = useState(-1);
  const loaded = useResource<QueryMetadata>(metadata ? null : '/query/suggestions');
  const meta = metadata ?? loaded;
  const slot = completion(value, cursor);
  const suggestionField = slot.qualifier === 'BY' ? 'assignee' : slot.field;
  const lookup =
    open && slot.kind === 'value' && !timeQualifier(slot) && slot.prefix.length <= 254 &&
    suggestionField && activeField(meta.data, slot)
      ? '/query/suggestions?' + new URLSearchParams({
          field: suggestionField, prefix: slot.prefix, quoted: String(slot.qualifier !== 'BY' && slot.quoted),
        })
      : null;
  const delayed = useDelayed(lookup, 120);
  const result = useResource<Suggestions>(lookup === delayed ? lookup : null);
  const choices = options(value, slot, meta.data, result.data);
  const show = open && choices.length > 0;
  const active = show && selected >= 0 && selected < choices.length;
  const problemId = id + '-error';
  useEffect(() => {
    if (active) list.current?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }, [active, selected]);
  useLayoutEffect(() => {
    const at = completionCaret.current;
    if (at === undefined) return;
    completionCaret.current = undefined;
    input.current?.setSelectionRange(at, at);
  }, [value]);
  useEffect(() => {
    if (focusRequest) input.current?.focus();
  }, [focusRequest]);
  function apply(option: Option) {
    const suffix = value.slice(slot.end);
    const space = !suffix || !/^[\s,)]/.test(suffix) ? ' ' : '';
    const next = value.slice(0, slot.start) + option.insert + space + suffix;
    if (maxLength !== undefined && next.length > maxLength) return;
    const at = slot.start + (option.caret ?? option.insert.length + space.length);
    if (next === value) input.current?.setSelectionRange(at, at);
    else completionCaret.current = at;
    change(next);
    setCursor(at);
    select(-1);
  }
  const parts = lex(value);
  return (
    <div className="query-editor-wrap">
      <label htmlFor={id} className="query-editor-label">
        {t('query.editor')}
      </label>
      <div className="query-input-wrap" data-invalid={!!problem || undefined}>
        <pre dir="ltr" aria-hidden="true" ref={backdrop}>
          {parts.map((p, i) => {
            const style = /^["']/.test(p.raw)
              ? 'literal'
              : keyword.test(p.raw)
                ? 'keyword'
                : parts[i + 1]?.raw === '('
                  ? 'function'
                  : /^[~!=<>]/.test(p.raw)
                    ? 'symbol'
                    : undefined;
            return (
              <span key={p.start} data-token={style}>
                {p.raw}
              </span>
            );
          })}
          {String.fromCharCode(10)}
        </pre>
        <textarea
          dir="ltr" id={id}
          value={value}
          ref={input}
          rows={3}
          required={required}
          maxLength={maxLength}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          placeholder={t('query.example')}
          aria-invalid={!!problem}
          aria-describedby={problem ? problemId : undefined}
          aria-autocomplete="list"
          aria-controls={show ? id + '-list' : undefined}
          aria-activedescendant={active ? id + '-option-' + selected : undefined}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onScroll={(e) => {
            if (backdrop.current) backdrop.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onSelect={(e) => {
            if (cursor !== e.currentTarget.selectionStart) {
              setCursor(e.currentTarget.selectionStart);
              select(-1);
            }
          }}
          onChange={(e) => {
            change(e.target.value);
            setOpen(true);
            setCursor(e.target.selectionStart);
            select(-1);
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              setOpen(false);
              run();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setOpen(false);
            } else if (e.ctrlKey && e.code === 'Space') {
              e.preventDefault();
              setOpen(true);
            } else if (show && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              select(
                e.key === 'ArrowDown'
                  ? (selected + 1) % choices.length
                  : selected <= 0
                    ? choices.length - 1
                    : selected - 1,
              );
            } else if (active && (e.key === 'Enter' || e.key === 'Tab')) {
              e.preventDefault();
              apply(choices[selected]!);
            }
          }}
        />
      </div>
      {show && (
        <div className="query-suggestions">
          <div className="query-suggest-heading">{t(`query.${slot.kind}`)}</div>
          <ul id={id + '-list'} ref={list} role="listbox" aria-label={t('query.suggestions')}>
            {choices.map((option, i) => (
              <li
                key={option.insert}
                id={id + '-option-' + i}
                role="option"
                aria-selected={active && selected === i}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => apply(option)}
              >
                {slot.kind === 'value' ? option.label : <bdi dir="ltr">{option.label}</bdi>}
                {option.description && translate(option.description) && <small className="muted">{translate(option.description)}</small>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Notice error={meta.error ?? result.error} />
      {problem && (
        <div id={problemId} role="alert" className="query-problem">
          <strong>{problem.message}</strong>
          {problem.line !== undefined && (
            <button
              className="text-btn"
              type="button"
              aria-label={t('query.locate')}
              onClick={() => {
                const at = problem.offset ?? 0;
                input.current?.focus();
                input.current?.setSelectionRange(at, Math.min(value.length, at + 1));
                setOpen(false);
              }}
            >
              {t('query.errorAt', { line: String(problem.line), column: String(problem.column) })}
            </button>
          )}
        </div>
      )}
      {actions}
    </div>
  );
}
