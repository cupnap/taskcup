import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent,
} from 'react';
import {
  accessRequestMentionSchema, documentReferences, mentionKey, mentionToken, type ChecklistTemplate, type IssueMention, type IssuePerson, type Page,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText, type MessageKey } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { useSession } from '../../session';
import { Avatar, Field, Notice } from '../../ui/components';
import { DocumentLimitNotice, DraftBanner, RichEditor, type DraftValue, type UploadedFile, type useDraft } from '../../ui/editor';
import { PlainTextField } from '../../ui/editor/PlainTextField';
import { Icon } from '../../ui/icon';
import { codeOf, useResource, useTask } from '../../ui/hooks';
import { issuePath, projectPath, searchMentionPeople, useDelayed, type MentionScope } from './api';
import { editMentionText, mentionText, pendingMention, replaceMentionText } from './mention-text';

type Scope = MentionScope;
type Props = {
  label: string;
  scope: Scope;
  name: string;
  rows: number;
  initial?: string;
  people?: IssueMention[];
  value?: string;
  onChange?: (value: string) => void;
  required?: boolean;
};
type MentionOption = IssueMention & {withoutAccess?: true};

const maxLength = 20000;

export function MentionEditor({
  label, scope, name, rows, initial = '', people, value, onChange, required,
}: Props) {
  const {t} = useText();
  const {user} = useSession();
  const accessRequest = useTask();
  const [local, setLocal] = useState(initial);
  const source = value ?? local;
  const change = onChange ?? setLocal;
  const input = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | undefined>(undefined);
  const listId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<string>();
  const [cursor, setCursor] = useState<{key: string; index: number}>();
  const [known, setKnown] = useState<Map<string, IssueMention>>(new Map());
  const [resolution, setResolution] = useState<{key: string; items?: IssueMention[]; error?: string}>();
  const [revision, setRevision] = useState(0);
  const path = 'issueKey' in scope ? issuePath(scope.issueKey) + '/mentions' : projectPath(scope.projectId) + '/issue-mentions';
  const accessPath = 'issueKey' in scope && user?.actions?.includes('permission-directory.people.browse')
    ? issuePath(scope.issueKey) + '/mention-access' : undefined;
  const parentId = 'parentId' in scope ? scope.parentId : undefined;
  const assigneeId = 'assigneeId' in scope ? scope.assigneeId : undefined;
  const labels = useMemo(() => new Map([
    ...(people ?? []).map((mention) => [mentionKey(mention), mention] as const),
    ...known,
    ...(resolution?.items ?? []).map((mention) => [mentionKey(mention), mention] as const),
  ]), [known, people, resolution?.items]);
  const model = useMemo(() => mentionText(source, labels, {
    person:t('issues.mention.unavailable'), team:t('issues.mention.unavailableTeam'),
  }), [source, labels, t]);
  const idsKey = [...new Set(model.mentions.map(mentionKey))].join(',');
  const delayedIds = useDelayed(idsKey, 120);
  const resolutionKey = JSON.stringify([path, parentId, assigneeId, idsKey, revision]);

  useEffect(() => {
    if (!delayedIds || idsKey !== delayedIds) return;
    let current = true;
    const ids = delayedIds.split(',').filter(id => !id.startsWith('team:'));
    const teamIds = delayedIds.split(',').filter(id => id.startsWith('team:')).map(id => id.slice(5));
    void command<{items: IssueMention[]}>(path + '/resolve', 'POST', {
      ...(ids.length && {ids}), ...(teamIds.length && {teamIds}), parentId, assigneeId,
    }).then(({items}) => {
      if (current) setResolution({key: resolutionKey, items});
    }, (error: unknown) => {
      if (current) setResolution({key: resolutionKey, error: codeOf(error)});
    });
    return () => {current = false;};
  }, [path, parentId, assigneeId, delayedIds, idsKey, resolutionKey]);
  const status = resolution?.key === resolutionKey ? resolution : undefined;
  const unavailable = !status?.items || !idsKey ? [] : idsKey.split(',').filter(key => !status.items?.some(mention => mentionKey(mention) === key));
  const unavailablePeople = unavailable.filter(key => !key.startsWith('team:'));

  const pending = pendingMention(model, caret);
  const key = pending && JSON.stringify(pending);
  const open = !!key && dismissed !== key;
  const query = open ? pending?.query : undefined;
  const delayedQuery = useDelayed(query, 120);
  const args = new URLSearchParams({q: query ?? '', limit: '8', includeTeams: 'true'});
  if (parentId) args.set('parentId', parentId);
  if (assigneeId) args.set('assigneeId', assigneeId);
  const result = useResource<Page<IssueMention>>(open && query === delayedQuery ? path + '?' + args : null);
  const candidateQuery = query?.trim() ?? '';
  const candidates = useResource<Page<IssuePerson>>(accessPath && query === delayedQuery && candidateQuery.length >= 2
    ? accessPath + '/candidates?' + new URLSearchParams({q: candidateQuery, limit: '8'}) : null);
  const visible = result.data?.items ?? [];
  const options: MentionOption[] = [...visible, ...(candidates.data?.items ?? [])
    .filter(person => !visible.some(value => mentionKey(value) === person.id))
    .map(person => ({id: person.id, name: person.name, withoutAccess: true as const}))];
  const index = cursor && cursor.key === key ? cursor.index : 0;
  const chosen = options[Math.min(index, options.length - 1)];
  const activeId = chosen && listId + '-' + mentionKey(chosen);
  const refresh = () => {
    result.refresh();
    setRevision((previous) => previous + 1);
  };
  useProjectEvents(scope.projectId, () => {}, refresh);

  useLayoutEffect(() => {
    if (pendingCaret.current === undefined) return;
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    setCaret(pendingCaret.current);
    pendingCaret.current = undefined;
  }, [source]);

  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({block: 'nearest'});
  }, [activeId]);

  function choose(mention: IssueMention) {
    if (!pending) return;
    const next = replaceMentionText(model,pending.start,pending.end,mentionToken(mention.id,mention.kind) + ' ');
    if (next.length > maxLength) return;
    setKnown(old => new Map(old).set(mentionKey(mention),mention));
    pendingCaret.current = pending.start + mention.name.length + 2;
    setDismissed(key);
    change(next);
    input.current?.focus();
  }

  function keyboard(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(key);
    } else if (event.key === 'Enter' && chosen) {
      event.preventDefault();
      choose(chosen);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length && key) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setCursor({key, index: (options.findIndex((person) => person === chosen) + step + options.length) % options.length});
    }
  }

  return (
    <div className="issue-mention-editor">
      <Field label={label} hint="issues.mention.hint">
        <textarea
          ref={input} value={model.visible} rows={rows} maxLength={maxLength} required={required}
          aria-autocomplete="list" aria-controls={open ? listId : undefined} aria-activedescendant={open ? activeId : undefined}
          onSelect={(event) => {
            const {selectionStart, selectionEnd} = event.currentTarget;
            setCaret(selectionStart === selectionEnd ? selectionStart : null);
          }}
          onFocus={(event) => setCaret(event.currentTarget.selectionStart)}
          onBlur={() => {setCaret(null); setDismissed(undefined);}}
          onKeyDown={keyboard}
          onChange={(event) => {
            const next = editMentionText(model, event.target.value, event.target.selectionStart);
            if (next.length > maxLength) return;
            change(next);
            setCaret(event.target.selectionStart);
            setDismissed(undefined);
            setCursor(undefined);
          }}
        />
      </Field>
      <input type="hidden" name={name} value={source} />
      {open && (
        <div className="issue-mention-popup">
          <ul id={listId} role="listbox" aria-label={t('issues.mention.choose')}>
            {options.map((mention) => (
              <li key={mentionKey(mention)} role="presentation">
                <button
                  type="button" role="option" tabIndex={-1} id={listId + '-' + mentionKey(mention)} aria-selected={mention === chosen}
                  onPointerDown={(event) => event.preventDefault()} onClick={() => choose(mention)}
                >
                  {mention.kind === 'team'
                    ? <span className="issue-mention-team-icon"><Icon name="users" /></span>
                    : <Avatar name={mention.name} />}
                  <span className="issue-mention-person">
                    <span className="issue-mention-name">{mention.name}</span>
                    {mention.withoutAccess && <small className="muted">{t('identity.mentionNoAccess')}</small>}
                  </span>
                  {mention.kind === 'team' && <span className="issue-mention-kind">{t('issues.mention.team')}</span>}
                </button>
              </li>
            ))}
          </ul>
          {!options.length && !result.error && (
            <p role="status">{t(result.data ? 'issues.mention.noMatches' : 'workspace.loading')}</p>
          )}
          <Notice error={result.error} />
        </div>
      )}
      {unavailable.length > 0 && <div className="issue-mention-warning">
        <p role="status">{t('issues.mention.warning')}</p>
        {accessPath && unavailablePeople.length > 0 && <button className="text-btn" type="button" disabled={accessRequest.busy} onClick={() => {
          void accessRequest.run(async () => {
            await send(accessPath, 'POST', accessRequestMentionSchema, {userIds: unavailablePeople.slice(0, 50)});
          }, 'identity.mentionAccessReceived');
        }}>{t('identity.mentionRequest')}</button>}
        <Notice {...accessRequest} />
      </div>}
      <Notice error={status?.error} />
    </div>
  );
}

function useMentionResolution(scope: Scope, ids: string[], offline=false) {
  const path = 'issueKey' in scope ? issuePath(scope.issueKey) + '/mentions' : projectPath(scope.projectId) + '/issue-mentions';
  const parentId = 'parentId' in scope ? scope.parentId : undefined;
  const assigneeId = 'assigneeId' in scope ? scope.assigneeId : undefined;
  const key = ids.join(',');
  const delayed = useDelayed(key, 300);
  const [state, setState] = useState<{key: string; items?: IssuePerson[]; error?: string}>();
  useEffect(() => {
    if (offline || !delayed || delayed !== key) return;
    let current = true;
    void command<{items: IssuePerson[]}>(path + '/resolve', 'POST', {ids: delayed.split(','), parentId, assigneeId}).then(
      ({items}) => {if (current) setState({key: delayed, items});},
      (error: unknown) => {if (current) setState({key: delayed, error: codeOf(error)});},
    );
    return () => {current = false;};
  }, [path, parentId, assigneeId, delayed, key,offline]);
  const status = state?.key === key ? state : undefined;
  return {unavailable: status?.items ? ids.filter(id => !status.items?.some(person => person.id === id)) : [], error: status?.error};
}

export type IssueTextFieldProps = {
  label: string;
  labelledBy?: string;
  required?: boolean;
  invalid?: boolean;
  value: DraftValue;
  onChange: (value: DraftValue) => void;
  draft?: ReturnType<typeof useDraft>;
  scope: Scope;
  people?: IssueMention[];
  mediaName?: (id: string) => string | undefined;
  mediaUrl?: (id: string) => string | undefined;
  upload?: (file: File) => Promise<UploadedFile>;
  uploadHint?: MessageKey;
  templates?: ChecklistTemplate[];
  rows?: number;
  autoFocus?: boolean;
  placeholder?: string;
  onSubmit?: () => void;
  onEscape?: () => void;
  offline?: boolean;
};

export function IssueTextField(props: IssueTextFieldProps) {
  const {t} = useText();
  const {value, onChange, draft, scope} = props;
  const {user} = useSession();
  const request = useTask();
  const accessPath = 'issueKey' in scope && user?.actions?.includes('permission-directory.people.browse')
    ? issuePath(scope.issueKey) + '/mention-access' : undefined;
  const names = useMemo(() => new Map((props.people ?? []).map((mention) => [mentionKey(mention), mention.name])), [props.people]);
  const mentionName = useCallback((id: string) => names.get(id), [names]);
  const scopeKey = JSON.stringify(scope);
  const searchPeople = useCallback((query: string, signal: AbortSignal) =>
    searchMentionPeople(JSON.parse(scopeKey) as Scope, query, signal, accessPath), [scopeKey, accessPath]);
  const ids = value.doc ? documentReferences(value.doc).mentionIds : [];
  const resolution = useMentionResolution(scope, value.doc ? ids : [],props.offline);
  return (
    <div className="issue-text-field">
      {draft?.pending && <DraftBanner savedAt={draft.pending.savedAt} restore={draft.restore} discard={draft.discard} />}
      {value.doc ? (
        <RichEditor key={draft?.revision} label={props.label} value={value.doc} onChange={(doc) => onChange({doc})}
          required={props.required} invalid={props.invalid}
          placeholder={props.placeholder} mentionName={mentionName} mediaName={props.mediaName} mediaUrl={props.mediaUrl}
          searchPeople={props.offline ? undefined : searchPeople} upload={props.upload} uploadHint={props.uploadHint} templates={props.templates}
          autoFocus={props.autoFocus} onSubmit={props.onSubmit} onEscape={props.onEscape} />
      ) : (
        <PlainTextField key={draft?.revision} label={props.label} labelledBy={props.labelledBy} rows={props.rows ?? 4}
          value={value.text} placeholder={props.placeholder} onChange={(text) => onChange({text})} autoFocus={props.autoFocus}
          required={props.required} invalid={props.invalid} onSubmit={props.onSubmit} onEscape={props.onEscape} />
      )}
      <DocumentLimitNotice doc={value.doc} />
      {resolution.unavailable.length > 0 && <div className="issue-mention-warning">
        <p role="status">{t('issues.mention.warning')}</p>
        {accessPath && <button type="button" className="text-btn" disabled={request.busy} onClick={() => {
          void request.run(async () => {
            await send(accessPath, 'POST', accessRequestMentionSchema, {userIds: resolution.unavailable.slice(0,50)});
          }, 'identity.mentionAccessReceived');
        }}>{t('identity.mentionRequest')}</button>}
        <Notice {...request}/>
      </div>}
      <Notice error={resolution.error} />
    </div>
  );
}
