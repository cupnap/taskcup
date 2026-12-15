import {RegionalTimestamp} from '../../ui/RegionalTimestamp';
import {AiDescriptionAssistant} from '../ai/DescriptionAssistant';
import {useSiteFeature} from '../admin-settings/presentation';
import { useEffect, useId, useMemo, useRef, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { issueHierarchyLevel, type EditorRenderer, type Issue, type IssueOptions, type IssuePatch, type IssueScreens, type IssueSearchResult, type IssueTransition, type Screen, type ScreenPins } from '@taskcup/shared';
import { Link } from 'react-router-dom';
import { command } from '../../client';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { Avatar, Field, Input, Loading, Notice } from '../../ui/components';
import { blankValue, DiscardConfirm, draftKey, sameValue, savedDraftValue, type ViewMedia } from '../../ui/editor';
import { ConflictPanel, useVersionedDraft } from '../../ui/editor/Conflict';
import { codeOf, useResource, useTask } from '../../ui/hooks';
import { resolutionLabel } from '../workflow/resolution-label';
import { DateInput } from '../../ui/DateInput';
import { Icon } from '../../ui/icon';
import { personLabel } from '../../ui/identity';
import { useChecklistTemplates, useFieldRenderer, useReadyFieldRenderer } from '../editor/api';
import { EditorSettingsStatus, useEditRenderer } from './editor-state';
import { useKeyboardCommand, type KeyboardCommand } from '../keyboard/commands';
import { IssueTextField } from './MentionEditor';
import { IssueLinkPreviews } from '../plugin-host/IssueLinkPreviews';
import { LabelPicker, readLabels } from './LabelPicker';
import { issueDetailFields, TransitionScreen } from './extensions';
import { useCustomCardFields } from '../customfields/issue-fields';
import { fieldOnScreen, hasScreenFieldLabel, screenFieldLabels, screenHasValue, ScreenTabs } from '../screens/issue-ui';
import type { useIssueMembers } from './api';
import { attachmentUrl, issueFormText, issuePath, projectPath, toggleChecklistItem, uploadAttachment, useIssueMedia } from './api';
import { IssuePicker, IssuePriorityBadge, IssueReference, IssueStatusPill, IssueText, IssueTypeBadge, More } from './common';
import {useDemoMode} from '../demo/Demo';

type FieldProps = {issue: Issue; save: (patch: IssuePatch) => Promise<void>; refresh: () => void};
type EditorProps = {
  message: MessageKey;
  value: ReactNode;
  editable: boolean;
  children: ReactNode;
  save: (data: FormData) => Promise<void>;
  onOpen?: () => void;
  shortcut?: Pick<KeyboardCommand, 'id' | 'label' | 'keys'>;
};

export function Editor({message, value, editable, children, save, onOpen, shortcut}: EditorProps) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const task = useTask();
  const trigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (open) editor.current?.querySelector<HTMLElement>('input:not([type="hidden"]),textarea,select,button')?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus();
    }
  }, [open]);
  function cancel() {
    restoreFocus.current = true;
    setOpen(false);
  }
  function startEditing() {
    const details = trigger.current?.closest('details');
    if (details) details.open = true;
    onOpen?.();
    setSubmitted(false);
    setOpen(true);
  }
  useKeyboardCommand(editable && !open && shortcut ? {...shortcut, group: 'issue', run: startEditing} : undefined);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const data = new FormData(event.currentTarget);
    setSubmitted(true);
    void task.run(async () => {
      await save(data);
      cancel();
    });
  }
  if (!open || !editable)
    return (
      <div className="issue-inline-value">
        <div>{value}</div>
        {editable && (
          <button
            ref={trigger}
            type="button"
            className="issue-edit-trigger"
            aria-label={t('issues.editField', {field: t(message)})}
            onClick={startEditing}
          >
            {t('issues.edit')}
          </button>
        )}
      </div>
    );

  return (
    <form
      ref={editor}
      className="issue-editor"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          cancel();
        }
      }}
    >
      {children}
      <Notice error={submitted ? task.error : undefined} />
      <div className="issue-actions">
        <button className="btn primary" disabled={task.busy} type="submit">{t('issues.save')}</button>
        <button className="btn" type="button" onClick={cancel}>{t('issues.cancel')}</button>
      </div>
    </form>
  );
}

const fieldValue = (form: FormData) => issueFormText(form, 'value');
export function IssueTitle({issue, save, compact, editable}: Pick<FieldProps, 'issue' | 'save'> & {
  compact?: boolean; editable: boolean;
}) {
  const {t} = useText();
  const Heading = compact ? 'h2' : 'h1';
  return (
    <Editor
      message="issues.field.title"
      value={<Heading className="issue-card-title">{issue.title}</Heading>}
      editable={editable && issue.actions.includes('issue.edit')}
      save={(data) => save({title: fieldValue(data)})}
    >
      <Input label={t('issues.field.title')} name="value" defaultValue={issue.title} maxLength={255} required />
    </Editor>
  );
}

export function IssueDescription({issue, save, refresh, version = 0}: FieldProps & {version?: number}) {
  const {t} = useText();
  const labelId = useId();
  const renderer = useFieldRenderer(issue.projectId, 'description');
  const media = useIssueMedia(issue.key, [issue.descriptionDocument], version);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const editable = issue.actions.includes('issue.edit');
  const editRequested = editing && editable;
  const availableRenderer = useReadyFieldRenderer(editable ? issue.projectId : '', 'description');
  const editRenderer = useEditRenderer(availableRenderer, editRequested);
  const empty = renderer === 'plain' ? !issue.description.trim() : !issue.descriptionDocument.content.length;
  function open() {
    if (!editable || editing) return;
    setNotice(undefined);
    setEditing(true);
  }
  function close() {
    setEditing(false);
    window.requestAnimationFrame(() => trigger.current?.focus());
  }
  return (
    <section className="issue-section issue-description">
      <h3 id={labelId}>{t('issues.field.description')}</h3>
      {editRequested && typeof editRenderer === 'string' ? (
        <DescriptionEditor issue={issue} labelId={labelId} renderer={editRenderer} save={save} refresh={refresh} close={close}
          media={media.media} mediaName={media.name} />
      ) : <>
        <div className="issue-inline-value">
          <div className="issue-description-view" data-editable={editable || undefined} onClick={(event) => {
            const target = event.target as HTMLElement;
            if (!target.closest('a,button,input,summary,select,label,.rt-code,.rt-table-wrap') && !window.getSelection()?.toString()) open();
          }}>
            {empty
              ? <p className="issue-muted" dir="auto">{t(editable ? 'issues.descriptionPlaceholder' : 'issues.noDescription')}</p>
              : <IssueText renderer={renderer} text={issue.description} document={issue.descriptionDocument} mentions={issue.mentions}
                media={media.media} onToggleTask={editable && availableRenderer === 'rich' ? async (localId, state) => {
                  setNotice(undefined);
                  try {
                    await toggleChecklistItem(issue.key, localId, state);
                  } catch (error) {
                    setNotice(codeOf(error));
                    throw error;
                  }
                  refresh();
                } : undefined} />}
            {!empty && <IssueLinkPreviews text={issue.description}/>}
          </div>
          {editable && (
            <button ref={trigger} type="button" className="issue-edit-trigger" onClick={open}
              aria-disabled={editRequested || undefined}
              aria-label={t('issues.editField', {field: t('issues.field.description')})}>
              {t('issues.edit')}
            </button>
          )}
        </div>
        {editRequested && typeof editRenderer !== 'string' && <div className="stack">
          <EditorSettingsStatus projectId={issue.projectId} error={editRenderer} />
          <div className="issue-actions">
            <button type="button" className="btn" onClick={close}>{t('issues.cancel')}</button>
          </div>
        </div>}
      </>}
      <Notice error={notice} />
    </section>
  );
}

function DescriptionEditor({issue, renderer, save, refresh, close, media, mediaName, labelId}: FieldProps & {
  renderer: EditorRenderer; close: () => void; labelId: string;
  media: (id: string) => ViewMedia | undefined; mediaName: (id: string) => string | undefined;
}) {
  const {t} = useText();
  const {user} = useSession();
  const templates = useChecklistTemplates(issue.projectId);
  const saved = savedDraftValue(issue.descriptionDocument, renderer, issue.description);
  const edit = useVersionedDraft(user ? draftKey({user: user.id, scope: issue.key, field: 'description'}) : undefined,
    saved, issue.descriptionVersion);
  const {initial, value, setValue, draft} = edit;
  const [confirming, setConfirming] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const task = useTask();
  const attach = !useDemoMode() && issue.actions.includes('issue.attach');
  const show = (shown: typeof value) => (
    <IssueText renderer={shown.doc ? 'rich' : 'plain'} text={shown.text ?? ''}
      document={shown.doc ?? issue.descriptionDocument} mentions={issue.mentions} media={media} />
  );
  function store(descriptionVersion: number) {
    const description = value.doc ?? value.text;
    if (task.busy) return;
    setSubmitted(true);
    void task.run(async () => {
      try {
        await save({description, descriptionVersion});
      } catch (error) {
        if (codeOf(error) === 'CONFLICT') {
          edit.raise();
          refresh();
        }
        throw error;
      }
      draft.finish();
      close();
    });
  }
  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (task.busy) return;
    if (sameValue(value, initial)) {
      draft.finish();
      close();
    } else if (edit.stale) edit.raise();
    else store(issue.descriptionVersion);
  }
  function cancel() {
    if (!sameValue(value, initial) && !blankValue(value)) setConfirming(true);
    else {
      draft.finish();
      close();
    }
  }
  return (
    <form className="issue-editor issue-description-editor" onSubmit={submit} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.target instanceof HTMLElement && event.target.isContentEditable) return;
      event.stopPropagation();
      cancel();
    }}>
      <IssueTextField label={t('issues.field.description')} labelledBy={labelId} value={value} onChange={setValue} draft={draft}
        scope={{issueKey: issue.key, projectId: issue.projectId}} people={issue.mentions} rows={7} autoFocus={!edit.conflict}
        mediaName={mediaName} mediaUrl={(id) => attachmentUrl(issue.key, id)} templates={templates}
        upload={attach ? (file) => uploadAttachment(issue.key, file) : undefined}
        uploadHint={attach ? undefined : 'issues.editor.uploadForbidden'} onSubmit={() => submit()} onEscape={cancel} />
      {!task.busy && !edit.conflict && !confirming &&
        <AiDescriptionAssistant issueKey={issue.key} renderer={renderer} value={value} replace={draft.replace}/>}
      {edit.conflict ? (
        <ConflictPanel current={show(saved)} mine={show(value)} busy={task.busy || !edit.stale}
          keepMine={() => {
            edit.keepMine();
            store(issue.descriptionVersion);
          }} takeCurrent={edit.takeCurrent} />
      ) : <Notice error={submitted && task.error !== 'CONFLICT' ? task.error : undefined} />}
      {confirming ? (
        <DiscardConfirm discard={() => {draft.finish(); close();}} keep={() => setConfirming(false)} />
      ) : (
        <div className="issue-actions">
          <button className="btn primary" disabled={task.busy} type="submit">{t('issues.save')}</button>
          <button className="btn" type="button" onClick={cancel}>{t('issues.cancel')}</button>
        </div>
      )}
    </form>
  );
}

const optionFields = [
  {key: 'typeId', options: 'types', data: 'type', label: 'issues.field.type', action: 'issue.edit'},
  {key: 'priorityId', options: 'priorities', data: 'priority', label: 'issues.field.priority', action: 'issue.edit'},
] as const;

export function Detail({message, children}: {message: MessageKey; children: ReactNode}) {
  const {t} = useText();
  return <div className="issue-detail-row"><dt>{t(message)}</dt><dd>{children}</dd></div>;
}

function OptionField({issue, options, save, spec}: Pick<FieldProps, 'issue' | 'save'> & {
  options?: IssueOptions; spec: typeof optionFields[number];
}) {
  const {t} = useText();
  const choice = issue[spec.data];
  const subtasksEnabled = useSiteFeature('subtasks');
  const choices = options?.[spec.options].filter(option =>
    subtasksEnabled || issue.type.subtask || !('subtask' in option && option.subtask));
  return (
    <Detail message={spec.label}>
      <Editor
        message={spec.label}
        value={spec.data === 'type' ? <IssueTypeBadge type={issue.type} /> : <IssuePriorityBadge priority={issue.priority} />}
        editable={issue.actions.includes(spec.action) && !!options}
        save={(data) => save({[spec.key]: fieldValue(data)})}
      >
        <Field label={t(spec.label)}>
          <select name="value" defaultValue={choice.id}>
            {choices?.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </Field>
      </Editor>
    </Detail>
  );
}

type IssueMembers = ReturnType<typeof useIssueMembers>;
function StatusField({issue, save}: Pick<FieldProps, 'issue' | 'save'>) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<{status: IssueTransition; issue: Issue}>();
  const menuId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const task = useTask();
  const canTransition = issue.actions.includes('issue.transition');
  const transitions = useResource<IssueTransition[]>(open && canTransition ? issuePath(issue.key) + '/transitions' : null);
  function showTransitions() {
    const button = toggle.current;
    if (!button) return;
    const details = button.closest('details');
    if (details) details.open = true;
    button.focus();
    transitions.refresh();
    setOpen(true);
  }
  useKeyboardCommand(canTransition ? {
    id: 'transition-issue', label: t('issues.changeStatus'), group: 'issue', run: showTransitions,
  } : undefined);
  return (
    <Detail message="issues.field.status">
      {canTransition ? (
        <div className="issue-transition" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
        }} onKeyDown={(event) => {
          if (event.code === 'Escape' && open) {
            event.stopPropagation();
            setOpen(false);
            toggle.current?.focus();
          }
        }}>
          <button ref={toggle} type="button" className="issue-status-trigger"
            aria-expanded={open} aria-controls={open ? menuId : undefined}
            onClick={() => {if (open) setOpen(false); else showTransitions();}}>
            <IssueStatusPill status={issue.status} /><Icon name="down" />
          </button>
          {open && (
            <div className="issue-transition-choices" id={menuId}>
              <Notice error={transitions.error ?? task.error} />
              {!transitions.data && !transitions.error && <Loading />}
              {transitions.data?.length === 0 && <span className="issue-muted">{t('issues.noTransitions')}</span>}
              {transitions.data?.map((status) => (
                <button key={status.id} type="button" className="text-btn" disabled={task.busy} onClick={() => {
                  if (status.screen) {
                    setOpen(false);
                    setSelection({status, issue});
                    return;
                  }
                  void task.run(async () => {
                    await save({statusId: status.id});
                    setOpen(false);
                    toggle.current?.focus();
                  });
                }}>{status.name}</button>
              ))}
            </div>
          )}
        </div>
      ) : <IssueStatusPill status={issue.status} />}
      {selection?.status.screen && TransitionScreen && <TransitionScreen
        issue={selection.issue} status={selection.status} screen={selection.status.screen} save={save}
        close={() => { setSelection(undefined); toggle.current?.focus(); }}
      />}
    </Detail>
  );
}

function IssueAssignee({issue, save, members}: Pick<FieldProps, 'issue' | 'save'> & {members: IssueMembers}) {
  const {t} = useText();
  const editable = issue.actions.includes('issue.assign');
  const unassignedEnabled = useSiteFeature('unassigned');
  const original = useRef(issue.assigneeId);
  const choices = members.items;
  const agent = issue.assignee;
  const list = agent && !choices.some(({userId}) => userId === agent.id)
    ? [{userId: agent.id, name: agent.name, active: agent.active}, ...choices]
    : choices;
  return (
    <Detail message="issues.field.assignee">
      <Editor
        message="issues.field.assignee"
        value={agent
          ? <span className="issue-person"><Avatar name={agent.name} />{personLabel(agent, t)}</span>
          : t('issues.unassigned')}
        editable={editable}
        onOpen={() => {original.current = issue.assigneeId;}}
        save={async (data) => {
          const assigneeId = fieldValue(data) || null;
          if (assigneeId !== original.current) await save({assigneeId, expectedAssigneeId: original.current});
        }}
      >
        <Field label={t('issues.field.assignee')}>
          <select name="value" defaultValue={agent?.id ?? ''}>
            {(!agent || unassignedEnabled) && <option value="">{t('issues.unassigned')}</option>}
            {list.map((member) => (
              <option key={member.userId} value={member.userId} disabled={member.active === false && member.userId !== agent?.id}>
                {personLabel(member, t)}
              </option>
            ))}
          </select>
        </Field>
        {members.hasMore && <More busy={members.busy} more={members.more} />}
        <Notice error={members.error} />
      </Editor>
    </Detail>
  );
}

function IssueParent({issue, parent, save, topHierarchyLevel}: Pick<FieldProps, 'issue' | 'save'> & {
  parent: IssueSearchResult | null | undefined; topHierarchyLevel: number;
}) {
  const {t} = useText();
  const [choice, setChoice] = useState<IssueSearchResult | null>(null);
  return (
    <Detail message="issues.field.parent">
      <Editor
        message="issues.field.parent"
        value={parent ? <IssueReference issue={parent} /> : t('issues.none')}
        editable={issueHierarchyLevel(issue.type) < topHierarchyLevel && issue.actions.includes('issue.edit') && (!issue.parentId || parent !== undefined)}
        onOpen={() => setChoice(parent ?? null)}
        save={() => save({parentId: choice?.id ?? null})}
      >
        <IssuePicker
          label={t('issues.field.parent')}
          hideLabel
          value={choice}
          onChange={setChoice}
          excludedId={issue.id}
          hierarchyLevel={issueHierarchyLevel(issue.type) + 1}
          projectId={issue.type.subtask ? issue.projectId : undefined}
        />
      </Editor>
    </Detail>
  );
}

export type IssueFieldExtension = {
  id: string;
  order?: number;
  Component: ComponentType<{issue: Issue; refresh: () => void}>;
};

const fieldFiles = import.meta.glob<{default: IssueFieldExtension[]}>('../*/issue-fields.tsx', {eager: true});

type PresentedField = {id: string; label: string; value: unknown; node: ReactNode};

function editField(issue: Issue, screen: Screen | null, field: string): Issue {
  return fieldOnScreen(screen, field) ? issue : {
    ...issue, actions: issue.actions.filter(action => action !== 'issue.edit' && action !== 'issue.assign'),
  };
}

export function IssueDetails({
  issue, save, refresh, parent, options, optionsError, members, presentation, reloadPresentation, parentError, children, version,
}: FieldProps & {
  parent: IssueSearchResult | null | undefined;
  options?: IssueOptions;
  optionsError?: string;
  parentError?: string;
  members: IssueMembers;
  presentation: IssueScreens;
  reloadPresentation: () => void;
  children: ReactNode;
  version: number;
}) {
  const {t, dateOnly} = useText();
  const demo = useDemoMode();
  // Field extensions may use the editors exported by this module.
  const extensions = useMemo(() => Object.values(fieldFiles).flatMap(file => file.default)
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0)), []);
  const pinnedHeading = useId();
  const detailsHeading = useId();
  const {layout, view, edit, canPin, canConfigure} = presentation;
  const fields = useCustomCardFields(issue, refresh, view, edit, true);
  const [pinUpdate, setPinUpdate] = useState<{issueId: string; pins: ScreenPins}>();
  const local = pinUpdate?.issueId === issue.id && pinUpdate.pins.version > presentation.pinVersion ? pinUpdate.pins : undefined;
  const pins = local?.fields ?? presentation.pins;
  const pinTask = useTask();
  const selected = useRef<string | undefined>(undefined);
  const detail = useRef<HTMLDivElement>(null);
  const canEdit = (field: string) => fieldOnScreen(edit, field) && issue.actions.includes('issue.edit');
  const requires = (field: string) => edit?.required.includes(field);
  const core = (id: keyof typeof screenFieldLabels, value: unknown, node: ReactNode): PresentedField =>
    ({id, label: t(screenFieldLabels[id]), value, node});
  const asDetail = (id: keyof typeof screenFieldLabels, value: unknown, node: ReactNode) =>
    core(id, value, <Detail message={screenFieldLabels[id]}>{node}</Detail>);
  const security = !demo && issueDetailFields.find(({id}) => id === 'permissions.security');
  const extensionExtras = extensions.filter(({id}) => id !== 'customFields' && !hasScreenFieldLabel(id));
  const items = [
    core('description', issue.description, <IssueDescription issue={editField(issue, edit, 'description')}
      save={save} refresh={refresh} version={version}/>),
    core('statusId', issue.statusId, <StatusField issue={issue} save={save}/>),
    asDetail('resolutionId', issue.resolution, issue.resolution ? resolutionLabel(issue.resolution, t) : t('issues.unresolved')),
    ...optionFields.map(spec => core(spec.key, issue[spec.key],
      <OptionField issue={editField(issue, edit, spec.key)} options={options} save={save} spec={spec}/>)),
    core('assigneeId', issue.assigneeId, <IssueAssignee issue={editField(issue, edit, 'assigneeId')} save={save} members={members}/>),
    asDetail('authorId', issue.author, <span className="issue-person"><Avatar name={issue.author.name}/>{issue.author.name}</span>),
    asDetail('labels', issue.labels, <Editor message="issues.field.labels"
      shortcut={{id: 'edit-labels', label: t('issues.editLabels'), keys: 'l'}}
      value={issue.labels.length > 0
        ? <span className="issue-tags">{issue.labels.map(value => <span key={value}>{value}</span>)}</span> : t('issues.none')}
      editable={canEdit('labels')} save={data => save({labels: readLabels(data,'value')})}>
      <LabelPicker label={t('issues.field.labels')} name="value" initial={issue.labels} required={requires('labels')}
        escapeClosesEditor />
    </Editor>),
    asDetail('dueDate', issue.dueDate, <Editor message="issues.field.dueDate"
      value={issue.dueDate ? <time dateTime={issue.dueDate}>{dateOnly(issue.dueDate)}</time> : t('issues.none')}
      editable={canEdit('dueDate')} save={data => save({dueDate: fieldValue(data) || null})}>
      <DateInput label={t('issues.field.dueDate')} name="value" defaultValue={issue.dueDate ?? ''} required={requires('dueDate')}/>
    </Editor>),
    core('parentId', issue.parentId, <IssueParent issue={editField(issue, edit, 'parentId')} parent={parent} save={save}
      topHierarchyLevel={options?.topHierarchyLevel ?? 1}/>),
    ...extensions.flatMap(({id, Component}) => {
      if (demo && id !== 'storyPoints' && id !== 'creator' || !hasScreenFieldLabel(id) || id.startsWith('epic') && !issue.type.epic ||
          id === 'components' && !issue.actions.includes('components.view') && !issue.extensions?.components ||
          id === 'creator' && !issue.extensions?.creator) return [];
      return [core(id, issue.extensions?.[id], <Component issue={editField(issue, edit, id)} refresh={refresh}/>)];
    }),
    ...fields.fields,
    asDetail('createdAt', issue.createdAt, <RegionalTimestamp value={issue.createdAt} />),
    asDetail('updatedAt', issue.updatedAt, <RegionalTimestamp value={issue.updatedAt} />),
    asDetail('resolvedAt', issue.resolvedAt,
      issue.resolvedAt ? <RegionalTimestamp value={issue.resolvedAt} /> : t('issues.none')),
    ...(security && fieldOnScreen(view, 'securityLevelId') ? [core('securityLevelId', issue.extensions?.securityLevelId,
      <security.Field key={version} issue={fieldOnScreen(edit, 'securityLevelId') ? issue : {
        ...issue, actions: issue.actions.filter(action => action !== 'permissions.security'),
      }} refresh={refresh}/>)] : []),
  ];
  const byId = new Map(items.map(item => [item.id, item]));
  const sections = new Map<string, string>(layout.map(({field, section}) => [field, section]));
  const sectionOf = (id: string) => sections.get(id) ?? (id === 'description' ? 'description' : 'context');
  const eligible = (id: string) => !['description', 'hidden'].includes(sectionOf(id)) && id !== 'securityLevelId';
  const shownPins = pins.filter(id => byId.has(id) && fieldOnScreen(view, id) && eligible(id));
  const activePins = new Set<string>(shownPins);
  const renderOrder = (ids: readonly string[]) => ids.flatMap(id => byId.get(id) ?? []);
  const order = (ids: readonly string[]) => [...new Set([...layout.map(item => item.field).filter(id => ids.includes(id)), ...ids])];
  const movePin = (id: string, offset: number) => {
    const index = pins.indexOf(id);
    const swap = shownPins[shownPins.indexOf(id) + offset];
    if (!swap) return;
    const next = [...pins];
    const target = pins.indexOf(swap);
    [next[index], next[target]] = [next[target]!, next[index]!];
    changePins(id, next);
  };
  function changePins(id: string, next: string[]) {
    if (pinTask.busy) return;
    selected.current = id;
    void pinTask.run(async () => {
      try {
        const updated = await command<ScreenPins>(issuePath(issue.key) + '/screens/pins', 'PUT', {
          version: local?.version ?? presentation.pinVersion, fields: next,
        });
        setPinUpdate({issueId: issue.id, pins: updated});
      } finally {
        reloadPresentation();
      }
    });
  }
  useEffect(() => {
    const id = selected.current;
    if (!id || pinTask.busy) return;
    const button = Array.from(detail.current?.querySelectorAll<HTMLButtonElement>('[data-screen-pin]') ?? [])
      .find(control => control.dataset.screenPin === id);
    if (button) {
      const more = button.closest('details');
      if (more) more.open = true;
      button.focus();
    } else {
      detail.current?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus();
    }
    selected.current = undefined;
  }, [pins, pinTask.busy]);
  const row = ({id, label, node}: PresentedField) => {
    if (id === 'securityLevelId' || id === 'description' && !eligible(id))
      return <div key={id}>{node}</div>;
    const pin = !demo && canPin && eligible(id);
    const isPinned = activePins.has(id);
    const position = shownPins.indexOf(id);
    const pinLabel = t(isPinned ? 'screens.unpin' : 'screens.pin') + ' · ' + label;
    return <div key={id} className="screen-field-row"
      draggable={isPinned && pin}
      onDragStart={event => event.dataTransfer.setData('application/x-taskcup-screen-field', id)}
      onDragOver={event => {if (isPinned && event.dataTransfer.types.includes('application/x-taskcup-screen-field')) event.preventDefault();}}
      onDrop={event => {
        if (!isPinned) return;
        const dragged = event.dataTransfer.getData('application/x-taskcup-screen-field');
        if (dragged === id || !shownPins.includes(dragged)) return;
        event.preventDefault();
        const next = pins.filter(field => field !== dragged);
        next.splice(next.indexOf(id), 0, dragged);
        changePins(dragged, next);
      }}>
      {id === 'description' ? node : <dl>{node}</dl>}
      {pin && <div className="screen-pin-controls">
        {isPinned && shownPins.length > 1 && <>
          <button className="icon-btn screen-pin-up" type="button" disabled={pinTask.busy || position === 0}
            aria-label={t('screens.pinEarlier', {field: label})} onClick={() => movePin(id, -1)}><Icon name="down"/></button>
          <button className="icon-btn" type="button" disabled={pinTask.busy || position === shownPins.length - 1}
            aria-label={t('screens.pinLater', {field: label})} onClick={() => movePin(id, 1)}><Icon name="down"/></button>
        </>}
        <button className="icon-btn" type="button" disabled={pinTask.busy}
          aria-label={pinLabel} title={pinLabel} aria-pressed={isPinned} data-screen-pin={id}
          onClick={() => changePins(id, isPinned ? pins.filter(field => field !== id) : [...pins, id])}><Icon name="bookmark"/></button>
      </div>}
    </div>;
  };
  const panel = (ids: readonly string[], key = '') => {
    const visible = renderOrder(order(ids)).filter(({id}) => sectionOf(id) !== 'hidden' && !activePins.has(id));
    const context = visible.filter(({id}) => sectionOf(id) === 'context' || sectionOf(id) === 'empty');
    const more = context.filter(({id, value}) => sectionOf(id) === 'empty' && !screenHasValue(value));
    const extras = new Set(more.map(({id}) => id));
    return <div className="issue-card-grid">
      <aside className="issue-detail-column">
        <section className="issue-fields" aria-labelledby={detailsHeading + key}>
          <div className="screen-detail-heading">
            <h3 id={detailsHeading + key}>{t('issues.details')}</h3>
            {!demo && canConfigure && <Link className="screen-configure" to={projectPath(issue.projectId) + '/settings/screens?' +
              new URLSearchParams({typeId: issue.typeId})}><Icon name="settings"/>{t('screens.configure')}</Link>}
          </div>
          <Notice error={optionsError ?? pinTask.error}/>
          {!options && !optionsError && issue.actions.includes('issue.edit') && <Loading/>}
          {shownPins.length > 0 && <section className="screen-field-group screen-pinned-fields" aria-labelledby={pinnedHeading}>
            <h4 id={pinnedHeading}>{t('screens.pinned')}</h4>
            {renderOrder(shownPins).map(row)}
          </section>}
          <div className="screen-field-group">{context.filter(({id}) => !extras.has(id)).map(row)}</div>
          {more.length > 0 && <details className="screen-field-group">
            <summary>{t('screens.moreFields')}</summary>{more.map(row)}
          </details>}
          {fields.support && <dl>{fields.support}</dl>}
          {!view && extensionExtras.map(({id, Component}) => <dl key={id}><Component issue={editField(issue, edit, id)} refresh={refresh}/></dl>)}
        </section>
        {!issue.archivedAt && issueDetailFields.filter(({id}) => !demo && id !== 'permissions.security').map(({id, Field, retainOnRefresh}) =>
          <Field key={retainOnRefresh ? id : id + version} issue={issue} refresh={refresh} editScreen={edit}/>)}
        <Notice error={parentError}/>
      </aside>
      <div className="issue-main-column">{visible.filter(({id}) => sectionOf(id) === 'description').map(row)}{children}</div>
    </div>;
  };
  return <div ref={detail}>
    {view ? <ScreenTabs tabs={view.tabs} panel={tab => panel(tab.fields, tab.id)}/> : panel(items.map(({id}) => id))}
  </div>;
}


export { Detail as IssueDetail, Editor as IssueFieldEditor };
