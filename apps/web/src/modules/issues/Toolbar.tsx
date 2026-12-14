import {useSiteFeature} from '../admin-settings/presentation';
import { useEffect, useId, useMemo, useRef, useState, type ContextType, type Dispatch, type FormEvent, type ReactNode, type SetStateAction } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  emptyDocument, issueHierarchyLevel, issueKeySchema, maxIssueKeyLength, plainTextDocument, readLegacyMarkdown, type ChecklistTemplate, type EditorRenderer, type IssueConfigDirection, type IssueCreation, type IssueOptions, type IssueSearchResult, type NavigationEntry, type Page, type QueryIssue, type IssueType, type Project, type Screen,
} from '@taskcup/shared';
import {command} from '../../client';
import {AiDraftDuplicates} from '../ai/SimilarIssues';
import {queueOfflineCreation, submitOfflineDraft, useOfflineQueue} from './create-offline';
import {useDescriptionTemplates} from '../issue-ops/Templates';
import {LoginProofStatus, useLoginProof} from '../mfa/LoginProof';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { SnapshotReads, usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { personLabel } from '../../ui/identity';
import {
  createIssue, issueFormText, issuePage, issuePath, projectPath, splitLabels,
  useIssueMembers, useDelayed,
} from './api';
import { IssuePicker, More } from './common';
import { useKeyboardCommand, useKeyboardPreferences } from '../keyboard/commands';
import { draftKey, useDraft, type DraftValue } from '../../ui/editor';
import { useChecklistTemplates, useReadyFieldRenderer } from '../editor/api';
import { EditorSettingsStatus, useEditRenderer } from './editor-state';
import { IssueTextField } from './MentionEditor';
import { quickTql } from '../query/editor';
import { SearchSnippet } from '../query/SearchSnippet';
import { issueCreateFields } from './extensions';
import { IssueSecurityCreateField } from '../permissions/Levels';
import { usePluginFormRules } from '../plugin-host/FormRules';
import { useCustomCreateFields } from '../customfields/issue-extensions';
import { readFields } from '../customfields/values';
import { fieldOnScreen, screenHasValue, ScreenTabs, type ScreenControl } from '../screens/issue-ui';
import {navigationHref} from '../views/navigation-state';
import {useRecentIssueResource, useVisibleIssueResource} from '../views/visible-issues';

import {type CreateRequest} from './create-request';
export {openIssueCreator} from './create-request';
export {CreateIssueSlot} from './CreateIssue';

export type CreateDraft = {title: string; type?: IssueType};
export type CachedCreationFields = {
  options:IssueOptions; renderer:EditorRenderer; templates:ChecklistTemplate[];
  subtasks:boolean; unassigned:boolean; reads:NonNullable<ContextType<typeof SnapshotReads>>;
};
const extensionFields = issueCreateFields.filter(({id}) => id !== 'customFields');

export function CreateIssueFields({project, options, request, draft, setDraft, close, createdHidden,createdQueued,cached}: {
  project: Project;
  options: IssueOptions;
  request: CreateRequest;
  draft: CreateDraft;
  setDraft: Dispatch<SetStateAction<CreateDraft>>;
  close: () => void;
  createdHidden: (key: string) => void;
  createdQueued?: () => void;
  cached?: CachedCreationFields;
}) {
  const {t} = useText();
  const nav = useNavigate();
  const {user} = useSession();
  const offlineUser = user && !user.anonymous && !request.linked && createdQueued ? user.id : undefined;
  const queueOnDisconnect = useOfflineQueue(offlineUser);
  const queueEnabled = !!cached || queueOnDisconnect;
  const queueId = useRef<string|undefined>(request.offlineDraft?.id);
  const proof = useLoginProof(projectPath(project.id) + '/issues/captcha');
  const task = useTask();
  const form = useRef<HTMLFormElement>(null);
  const descriptionField = useRef<HTMLDivElement>(null);
  const [invalidDescription, setInvalidDescription] = useState<ScreenControl>();
  const liveRenderer = useEditRenderer(useReadyFieldRenderer(cached ? '' : project.id, 'description'));
  const renderer = cached?.renderer ?? liveRenderer;
  const rendererReady = typeof renderer === 'string';
  const liveTemplates = useChecklistTemplates(cached ? '' : project.id);
  const templates = cached?.templates ?? liveTemplates;
  const assign = project.actions.includes('issue.assign');
  const members = useIssueMembers(assign ? project.id : undefined);
  const [assigneeId, setAssigneeId] = useState('');
  const [pickedPriority,setPickedPriority]=useState<string>();
  const priorityId=pickedPriority??options.priorities.find(priority => priority.isDefault)?.id??options.priorities[0]?.id??'';
  const parentLevel = request.parent ? issueHierarchyLevel(request.parent.type) : undefined;
  const isChildOfEpic = parentLevel !== undefined && parentLevel > 0;
  const topLevel = options.topHierarchyLevel ?? 1;
  const liveSubtasks = useSiteFeature('subtasks');
  const liveUnassigned = useSiteFeature('unassigned');
  const subtasksEnabled = cached?.subtasks ?? liveSubtasks;
  const unassignedEnabled = cached?.unassigned ?? liveUnassigned;
  const types = options.types.filter((type) =>
    (subtasksEnabled || !type.subtask) && (parentLevel === undefined || issueHierarchyLevel(type) === parentLevel - 1),
  );
  const [parent, setParent] = useState<IssueSearchResult | null>(request.parent ?? null);
  const preferred = draft.type;
  const selectedType = types.find((type) => type.id === preferred?.id)
    ?? types.find((type) => preferred && type.name === preferred.name && issueHierarchyLevel(type) === issueHierarchyLevel(preferred))
    ?? types.find((type) => type.isDefault) ?? types[0];
  const typeId = selectedType?.id ?? '';
  useEffect(() => {
    if (selectedType && selectedType.id !== preferred?.id) setDraft((current) => ({...current, type: selectedType}));
  }, [preferred?.id, selectedType, setDraft]);
  const needsParent = selectedType?.subtask;
  const descriptions = useDescriptionTemplates(project.id);
  const template = descriptions.data?.find(template => template.typeId === typeId)?.description;
  const initialText = request.description;
  const initialDescription = useInitialDescription(initialText, renderer, template);
  const [edit, setEdit] = useState<{value:DraftValue; editorKey:string}>();
  const editorKey = edit?.editorKey ?? renderer + ':' + typeId + ':' + (template !== undefined);
  const offlineDescription = useOfflineDescription(request.offlineDraft,renderer);
  const editedDescription = edit?.value ?? offlineDescription;
  const setDescription = (value: DraftValue) => setEdit({value,editorKey});
  const description = editedDescription ?? initialDescription;
  const formRules=usePluginFormRules({view:'create',projectId:project.id,issueTypeId:typeId},
    {title:draft.title,description:description.doc??description.text,priorityId,assigneeId:assigneeId==='unassigned'?'':assigneeId});
  const descriptionDraft = useDraft(rendererReady && initialText === undefined && user && !request.offlineDraft && !cached ? draftKey({user: user.id, scope: 'new:' + project.id, field: 'description'}) : undefined,
    initialDescription, description, setDescription);
  const linkTypes = usePages<IssueConfigDirection>(request.linked ? issuePath(request.linked.key) + '/links/types' : null);
  const screen = useResource<Screen | null>(typeId ? projectPath(project.id) + '/screens/create?' + new URLSearchParams({typeId}) : null);
  const custom = useCustomCreateFields(project, typeId, screen.data,formRules);
  const allows = (name: string) => fieldOnScreen(screen.data ?? null, name);
  const required = (name: string) => formRules.required(name,screen.data?.required.includes(name));
  const selectedLevel = selectedType && issueHierarchyLevel(selectedType);
  const canUseParent = selectedLevel !== undefined && selectedLevel < topLevel && (needsParent || allows('parentId'));
  const blockedEpic = Boolean(isChildOfEpic && screen.data && !canUseParent);
  const waitingForDescription = !rendererReady && allows('description') && (required('description') || initialText !== undefined);
  const blocked = !selectedType || screen.data === undefined || blockedEpic ||
    waitingForDescription || (canUseParent && (needsParent || required('parentId')) && !parent);
  const descriptionLabel = formRules.label('description',t('issues.field.description'));
  const descriptionValue = description.doc ?? description.text;
  const savesDescription = allows('description') && (editedDescription !== undefined || request.description !== undefined);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || task.busy) return;
    if (required('description') && !screenHasValue(descriptionValue)) {
      const tabId = screen.data?.tabs.find(tab => tab.fields.includes('description'))?.id;
      const element = descriptionField.current?.querySelector<HTMLElement>('textarea,[role="textbox"]');
      if (tabId && element) setInvalidDescription({tabId, element});
      return;
    }
    const data = formRules.formData(event.currentTarget);
    const field = (name: string) => issueFormText(data, name);
    if (request.linked && !field('linkType')) return;
    const assignee = field('assigneeId');
    const securityLevel = field('securityLevelId');
    const extensions = Object.fromEntries(extensionFields
      .filter(({id}) => allows(id)).map(({id, read}) => [id, read(data)]).filter(([, value]) => value !== undefined));
    const customFields = readFields(data);
    if (Object.keys(customFields).length) extensions.customFields = customFields;
    void task.run(async () => {
      if (user?.anonymous && !await proof.solve()) return;
      const fields = {
        captcha: proof.take(),
        title: field('title'),
        typeId: typeId || undefined,
        description: savesDescription ? descriptionValue : undefined,
        priorityId: field('priorityId') || undefined,
        statusId: field('statusId') || undefined,
        assigneeId: assignee === 'unassigned' ? null : assignee || undefined,
        securityLevelId: securityLevel === 'none' ? null : securityLevel || undefined,
        labels: formRules.visible('labels',required('labels')) && data.has('labels') ? splitLabels(field('labels')) : undefined,
        dueDate: formRules.visible('dueDate',required('dueDate')) && data.has('dueDate') ? field('dueDate') || null : undefined,
        parentId: canUseParent ? parent?.id : undefined,
        ...(Object.keys(extensions).length ? {extensions} : {}),
      };
      if (queueEnabled && offlineUser) {
        queueId.current ??= crypto.randomUUID();
        await queueOfflineCreation(offlineUser,queueId.current,project,selectedType?.name ?? '',options,fields,!!cached);
        descriptionDraft.finish();
        createdQueued?.();
        return;
      }
      let issue:IssueCreation;
      if (request.offlineDraft && user && !user.anonymous) {
        issue = await submitOfflineDraft(project.id,user.id,request.offlineDraft.id,fields);
      } else if (request.linked) {
        issue = await command<IssueCreation>(issuePath(request.linked.key) + '/create-linked','POST',{
          projectId:project.id,type:field('linkType'),issue:fields,
        });
      } else {
        issue = await (request.submit ? request.submit(fields) : createIssue(project.id,fields));
      }
      descriptionDraft.finish();
      if (request.created) {
        request.created(issue);
        close();
        return;
      }
      if ('hiddenBySecurity' in issue) {
        createdHidden(issue.key);
        return;
      }
      close();
      const projectBase = projectPath(project.id) + '/issues';
      if (request.parent)
        void nav(projectBase + '?' + new URLSearchParams({issue: issue.key}));
      else
        void nav(issuePage(issue.key));
    });
  }
  const typeSelector = <Field label={t('issues.field.type')}>
    <select name="typeId" value={typeId} onChange={event => {
      const type = types.find(({id}) => id === event.target.value);
      if (type) setDraft(current => ({...current, type}));
      if (!request.parent) setParent(null);
      setAssigneeId('');
      setInvalidDescription(undefined);
    }} required>
      {types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
    </select>
  </Field>;
  const controls: Record<string, ReactNode> = {
    title: <div className="ai-dialog-panel">
      <Input required autoFocus maxLength={255} name="title" label={formRules.label('title',t('issues.field.title'))} value={draft.title}
        onChange={event => {
          const title = event.target.value;
          setDraft(current => ({...current, title}));
        }}/>
      <AiDraftDuplicates projectId={project.id} title={draft.title}/>
    </div>,
    description: formRules.decorate('description',!rendererReady ? <div className="field">
      <span className="field-caption">{descriptionLabel}</span>
      <EditorSettingsStatus projectId={project.id} error={renderer} />
    </div> : <div className="field" ref={descriptionField}>
      {description.doc && <span className="field-caption" aria-hidden="true">{descriptionLabel}</span>}
      {formRules.writable('description',required('description')) ? <IssueTextField key={editorKey} label={descriptionLabel} value={description} onChange={value => {
        setDescription(value);
        setInvalidDescription(undefined);
      }} draft={descriptionDraft} required={required('description')} invalid={!!invalidDescription}
        rows={4} templates={templates} uploadHint="issues.editor.uploadUnavailable" onSubmit={() => form.current?.requestSubmit()} onEscape={close} offline={!!cached}
        scope={{projectId: project.id, parentId: needsParent ? parent?.id : undefined,
          assigneeId: assigneeId && assigneeId !== 'unassigned' ? assigneeId : undefined}}/>
        : <p>{description.text ?? formRules.description('description')}</p>}
      {invalidDescription && <p className="notice error" role="alert">{t('screens.requiredField', {name: descriptionLabel})}</p>}
    </div>,required('description')),
    priorityId: formRules.decorate('priorityId',<Field label={formRules.label('priorityId',t('issues.field.priority'))}>
      <select name="priorityId" defaultValue={formRules.text('priorityId',priorityId)} onChange={event=>setPickedPriority(event.target.value)} required={required('priorityId')}>
        {options.priorities.filter(priority=>formRules.admitsOption('priorityId',priority.id,priorityId)).map(priority =>
          <option key={priority.id} value={priority.id}>{formRules.optionLabel('priorityId',priority.id,priority.name)}</option>)}
      </select>
    </Field>,required('priorityId')),
    statusId: <Field label={t('issues.field.status')}>
      <select name="statusId" required={required('statusId')}>
        <option value="">{t('screens.automaticStatus')}</option>
        {options.statuses.map(status => <option key={status.id} value={status.id}>{status.name}</option>)}
      </select>
    </Field>,
    assigneeId: assign && formRules.decorate('assigneeId',<div>
      <Field label={formRules.label('assigneeId',t('issues.field.assignee'))}>
        <select key={typeId} name="assigneeId" defaultValue={formRules.text('assigneeId',assigneeId)} onChange={event => setAssigneeId(event.target.value)} required={required('assigneeId')}>
          <option value="">{t('issues.automaticAssignee')}</option>
          {!required('assigneeId') && unassignedEnabled && <option value="unassigned">{t('issues.unassigned')}</option>}
          {members.items.filter(member=>formRules.admitsOption('assigneeId',member.userId,assigneeId)).map(member => (
            <option key={member.userId} value={member.userId} disabled={member.active === false}>{formRules.optionLabel('assigneeId',member.userId,personLabel(member, t))}</option>
          ))}
        </select>
      </Field>
      {members.hasMore && <More busy={members.busy} more={members.more}/>}
      <Notice error={members.error}/>
    </div>,required('assigneeId')),
    securityLevelId: selectedType && !needsParent && project.actions.includes('permissions.security') &&
      <IssueSecurityCreateField projectId={project.id}/>,
    labels: formRules.decorate('labels',<Input name="labels" label={formRules.label('labels',t('issues.field.labels'))}
      hint="issues.labelsHint" defaultValue={formRules.text('labels','')} required={required('labels')}/>,required('labels')),
    dueDate: formRules.decorate('dueDate',<DateInput name="dueDate" label={formRules.label('dueDate',t('issues.field.dueDate'))}
      defaultValue={formRules.text('dueDate','')} required={required('dueDate')}/>,required('dueDate')),
    parentId: request.parent
      ? <p className="issue-muted">{t('issues.field.parent')} <code>{request.parent.key}</code></p>
      : selectedLevel !== undefined && selectedLevel < topLevel &&
        <IssuePicker key={selectedLevel} label={t('issues.field.parent')} value={parent}
          onChange={setParent} projectId={needsParent ? project.id : undefined} hierarchyLevel={selectedLevel + 1}/>,
    ...Object.fromEntries(extensionFields.map(({id, Field: ExtraField}) => [id,
      <ExtraField project={project} options={options} typeId={typeId} required={required(id)}/>])),
    ...custom.controls,
  };
  return (
    <form className="stack" ref={form} onSubmit={submit} onChange={formRules.track}>
      {request.linked && <LinkTypeField linked={request.linked} linkTypes={linkTypes}/>}
      <CreationControls controls={controls} typeSelector={typeSelector} screen={screen.data} typeId={typeId}
        needsParent={needsParent} focusControl={invalidDescription} customIds={Object.keys(custom.controls)}/>
      {!types.length && <p className="issue-muted">{t('issues.noChildType')}</p>}
      {custom.support}
      {screen.data === undefined && <>{screen.error ? <Notice error={screen.error}/> : <Loading/>}</>}
      {blockedEpic && request.parent && <p className="notice error" role="alert">
        {t('screens.epicParentUnavailable', {key: request.parent.key})}
      </p>}
      {request.description !== undefined && screen.data && !allows('description') &&
        <p className="notice" role="status">{t('ai.childDescriptionUnavailable')}</p>}

      <LoginProofStatus state={proof.state} posting />
      <Notice error={task.error} />
      <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" onClick={close}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy || blocked || (!!request.linked && !linkTypes.items.length)}>
          {t(queueEnabled ? 'pwa.queueAction' : request.linked ? 'issue-ops.linked' : parentLevel === 0 ? 'issues.createSubtask' : 'issues.createIssue')}
        </button>
      </div>
    </form>
  );
}

function CreationControls({controls,typeSelector,screen,typeId,needsParent,focusControl,customIds}: {
  controls:Record<string,ReactNode>; typeSelector:ReactNode; screen:Screen|null|undefined; typeId:string;
  needsParent:boolean|undefined; focusControl?:ScreenControl; customIds:string[];
}) {
  const {t} = useText();
  const group = (ids:readonly string[]) => ids.map(id => <Control key={id} node={controls[id]}/>);
  if (screen === null) return <>
    {controls.title}
    {typeSelector}
    {controls.description}
    <div className="issue-form-grid">{controls.priorityId}{controls.assigneeId}</div>
    {controls.securityLevelId}
    <div className="issue-form-grid">{controls.labels}{controls.dueDate}</div>
    {controls.parentId}
    {group(extensionFields.map(({id}) => id))}
    {customIds.length > 0 && <fieldset className="cf-create">
      <legend>{t('customfields.fields')}</legend>{group(customIds)}
    </fieldset>}
  </>;
  return <>
    {typeSelector}
    {screen && <>
      {!fieldOnScreen(screen,'title') && controls.title}
      {needsParent && !fieldOnScreen(screen,'parentId') && controls.parentId}
      <ScreenTabs key={typeId + ':' + screen.id} tabs={screen.tabs} keepMounted focusControl={focusControl} panel={tab =>
        <div className="screen-form-controls">{group(tab.fields)}</div>}/>
    </>}
  </>;
}

function LinkTypeField({linked, linkTypes}: {linked: IssueSearchResult; linkTypes: ReturnType<typeof usePages<IssueConfigDirection>>}) {
  const {t, lookup} = useText();
  return <>
    {linkTypes.items.length > 0 && <Field label={t('issue-ops.linkedTo',{key:linked.key})}>
      <select name="linkType" required defaultValue={linkTypes.items.some(type => type.key === 'relates') ? 'relates' : undefined}>
        {linkTypes.items.map(type => <option key={type.key} value={type.key}>
          {(type.legacyLabel && lookup('issues.link.' + type.key)) || type.label}
        </option>)}
      </select>
    </Field>}
    {!linkTypes.loaded && !linkTypes.error && <Loading/>}
    {linkTypes.loaded && !linkTypes.items.length && <p className="muted">{t('issues.noLinkTypes')}</p>}
    <Notice error={linkTypes.error}/>
    {linkTypes.hasMore && <More busy={linkTypes.busy} more={linkTypes.more}/>}
  </>;
}

function Control({node}: {node: ReactNode}) { return <>{node}</>; }

export function IssueSearchSlot() {
  const {t} = useText();
  const {user} = useSession();
  const {preferences} = useKeyboardPreferences();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapper = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const tql = quickTql(query);
  const text = query.trim();
  const delayed = useDelayed(text);
  const results = useVisibleIssueResource<QueryIssue>(open && text && text === delayed
    ? '/query/global?' + new URLSearchParams({text}) : null);
  const showRecent = open && !text && (user?.actions?.includes('views.personal.read') ?? false);
  const recentIssues = useRecentIssueResource(showRecent);
  const recentPlaces = useResource<Page<NavigationEntry>>(showRecent ? '/views/navigation?mode=recent&limit=5' : null);
  const searchPage = '/search?' + new URLSearchParams({q:tql});
  const nav = useNavigate();
  function showSearch() {
    setOpen(true);
    input.current?.focus();
  }
  useKeyboardCommand({id: 'search-issues', label: t('issues.search'), keys: '/', group: 'global', run: showSearch});
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [open]);

  return (
    <span className="issue-global-search" ref={wrapper}>
      <button
        type="button" className="btn issue-search-trigger" ref={trigger}
        aria-label={t('issues.search')} aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-keyshortcuts={preferences.enabled ? '/' : undefined} onClick={() => setOpen(!open)}
      >
        <i className="issue-magnify" aria-hidden="true" />
        <span>{t('issues.search')}</span>
      </button>
      {open && (
        <span className="issue-search-popup" id={panelId} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }
        }}>
          <form onSubmit={(event) => {
            event.preventDefault();
            const key = issueKeySchema.safeParse(query.trim());
            setOpen(false);
            void nav(key.success ? issuePage(key.data) : searchPage);
          }}>
            <input
              ref={input} type="search" value={query} maxLength={maxIssueKeyLength}
              aria-label={t('issues.search')} placeholder={t('issues.searchHint')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </form>
          <Notice error={results.error} />
          {!text && !recentIssues.data?.items.length && !recentPlaces.data?.items.length &&
            <span className="issue-muted">{t('issues.noSearch')}</span>}
          {!text && !!recentIssues.data?.items.length && <>
            <span className="issue-muted">{t('views.recentIssues')}</span>
            <ul className="issue-search-results">
              {recentIssues.data.items.map(item => <li key={item.id}>
                <Link className="issue-reference" to={issuePage(item.key)} onClick={() => setOpen(false)}>
                  <code>{item.key}</code><span>{item.title}</span>
                </Link>
              </li>)}
            </ul>
          </>}
          {!text && !!recentPlaces.data?.items.length && <>
            <span className="issue-muted">{t('views.recentPlaces')}</span>
            <ul className="issue-search-results">
              {recentPlaces.data.items.map(item => <li key={item.kind + item.id}>
                <Link className="issue-reference" to={navigationHref(item)} onClick={() => setOpen(false)}>
                  <span>{item.name}</span>
                </Link>
              </li>)}
            </ul>
          </>}
          {text && !results.data && !results.error && <Loading />}
          {results.data && !results.data.items.length && <span className="issue-muted">{t('issues.noMatches')}</span>}
          {results.data && results.data.items.length > 0 && (
            <ul className="issue-search-results">
              {results.data.items.map((item) => (
                <li key={item.id}>
                  <Link className="issue-reference" to={issuePage(item.key)} onClick={() => {setOpen(false); setQuery('');}}>
                    <code>{item.key}</code>
                    <span>{item.title}{item.highlight && <SearchSnippet text={item.highlight} />}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <Link className="query-advanced-link" to={searchPage} onClick={() => setOpen(false)}>
            {t('query.advanced')}<Icon name="arrow"/>
          </Link>
        </span>
      )}
    </span>
  );
}


function useInitialDescription(initialText:string|undefined, renderer:unknown, template:string|undefined) {
  return useMemo<DraftValue>(() => {
    if (typeof renderer !== 'string') return {text: ''};
    if (renderer === 'plain') return {text: initialText ?? template ?? ''};
    if (initialText !== undefined) return {doc: plainTextDocument(initialText)};
    return {doc: template ? readLegacyMarkdown(template) : emptyDocument()};
  }, [initialText, renderer, template]);
}

function useOfflineDescription(offline:CreateRequest['offlineDraft'],renderer:unknown) {
  return useMemo<DraftValue | undefined>(() => {
    if (!offline) return;
    return renderer === 'plain' ? {text:offline.description} : {doc:readLegacyMarkdown(offline.description)};
  }, [renderer,offline]);
}
