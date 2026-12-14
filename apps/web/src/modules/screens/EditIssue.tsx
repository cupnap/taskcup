import {useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactElement} from 'react';
import {
  environmentSchema, epicStatusSchema, idSchema, issueComponentSchema, issueHierarchyLevel, issueVersionIdsSchema, screenEditFields,
  planTargetDatesSchema, startDateSchema, type CustomFieldDefinition, type Issue, type IssueLevelSelection, type IssuePatch, type IssueSearchResult, type Screen,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {useSiteFeature} from '../admin-settings/presentation';
import {pointsOf} from '../boards/issue-fields';
import {IssueComponentPicker, readComponentSelection} from '../components/IssuePicker';
import {
  customValues, editableField, ModifiedValueInput, PageControls, projectFields, readFields, ReferencePages, usePeople,
  useReferenceDirectories, usesPeople, withStoredGroupNames,
} from '../customfields/values';
import {EpicColorInput, EpicStatusInput} from '../issue-extras/issue-fields';
import {colorOf, epicNameOf} from '../issue-extras/values';
import {issueFormText, issuePath, splitLabels, useIssueMembers, useIssueOptions} from '../issues/api';
import {IssueDialog, IssuePicker} from '../issues/common';
import {IssueDescriptionField, useIssueDescriptionForm} from '../issues/description-form';
import {usePluginFormRules} from '../plugin-host/FormRules';
import {issueEditFields} from '../issues/extensions';
import {issueVersionFields as versionFields} from '../releases/issue-extensions';
import {VersionPicker} from '../releases/VersionPicker';
import {screenFieldLabels, screenHasValue, ScreenTabs} from './issue-ui';

const textFields = ['title', 'typeId', 'priorityId'] as const;
const nullableFields = ['assigneeId', 'dueDate'] as const;
const extraFields = ['startDate', 'environment', 'epicName', 'epicColor', 'epicStatus', 'storyPoints'] as const;
const editableFields = new Set<string>(screenEditFields);
const changed = (left: unknown, right: unknown) => JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);

function VersionInput({issue, field, label}: {issue: Issue; field: typeof versionFields[number]; label: string}) {
  const [ids, setIds] = useState(() => issueVersionIdsSchema.safeParse(issue.extensions?.[field]).data ?? []);
  return <VersionPicker projectId={issue.projectId} name={field} label={label} value={ids} onChange={setIds} multiple/>;
}

export function EditIssue({issue: currentIssue, screen: currentScreen, parent, save, close, assignmentOnly}: {
  issue: Issue; screen: Screen | null; parent: IssueSearchResult | null | undefined;
  save: (patch: IssuePatch) => Promise<void>;
  close: () => void;
  assignmentOnly?: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  // Compare form controls against their loaded values. The description tracks its own revision.
  const [issue] = useState(currentIssue);
  const [screen] = useState<Pick<Screen, 'tabs' | 'required'>>(() => currentScreen ?? {
    tabs: [{
      id: 'built-in',
      name: t('issues.details'),
      fields: screenEditFields.filter(field => field !== 'securityLevelId'),
    }],
    required: [],
  });
  const unassignedEnabled = useSiteFeature('unassigned');
  const [priorityId,setPriorityId]=useState(issue.priorityId);
  const [assigneeId,setAssigneeId]=useState(issue.assigneeId??'');
  const initial = customValues(issue.extensions);
  const formRules=usePluginFormRules({view:'edit',projectId:issue.projectId,issueTypeId:issue.typeId,issueId:issue.id},
    {...initial,title:issue.title,description:currentIssue.description,priorityId,assigneeId,
      labels:issue.labels.join(', '),dueDate:issue.dueDate});
  const formRef = useRef<HTMLFormElement>(null);
  const [chosenParent, setChosenParent] = useState<IssueSearchResult | null>();
  const [requiredField, setRequiredField] = useState<string>();
  const requiredNotice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {if (requiredField) requiredNotice.current?.focus();}, [requiredField]);

  const permitted = editableScreenFields(screen,issue,assignmentOnly);
  const assigned = new Set(permitted);
  const description = useIssueDescriptionForm(currentIssue, assigned.has('description'));
  const descriptionPending = assigned.has('description') && !description.value;
  const custom = permitted.filter(field => idSchema.safeParse(field).success);
  const needsOptions = assigned.has('priorityId') || assigned.has('typeId') || assigned.has('parentId');
  const needsSecurity = assigned.has('securityLevelId');
  const security = useResource<IssueLevelSelection>(needsSecurity ? issuePath(issue.key) + '/security' : null);
  const options = useIssueOptions(needsOptions ? issue.projectId : undefined);
  const members = useIssueMembers(assigned.has('assigneeId') ? issue.projectId : undefined);
  const definitions = usePages<CustomFieldDefinition>(custom.length ? projectFields(issue.projectId) + '?typeId=' + issue.typeId : null);
  const customFields = definitions.items.filter(field => assigned.has(field.id) && editableField(field));
  const known = new Set(definitions.items.map(field => field.id));
  const requestedMore = custom.some(id => !known.has(id));
  const {busy: fieldsBusy, hasMore, more, error: fieldsError} = definitions;
  useEffect(() => {
    if (requestedMore && hasMore && !fieldsBusy && !fieldsError) more();
  }, [requestedMore, hasMore, fieldsBusy, fieldsError, more]);

  const kinds = customFields.map(field => field.kind);
  const people = usePeople(issue.projectId, kinds.some(usesPeople));
  const directories = useReferenceDirectories(issue.projectId, kinds, issue.actions.includes('permissions.manage'));
  const references = withStoredGroupNames(directories.references, issue.extensions);
  const extensions = issue.extensions;
  const components = issueComponentSchema.array().safeParse(extensions?.components).data ?? [];
  const storyPoints = pointsOf(issue);
  const startDate = startDateSchema.safeParse(extensions?.startDate).data ?? null;
  const targetDates = planTargetDatesSchema.safeParse(extensions?.targetDates).data ?? {start:null,end:null};
  const environment = environmentSchema.safeParse(extensions?.environment).data ?? '';
  const epicName = epicNameOf(issue);
  const epicColor = colorOf(issue);
  const epicStatus = epicStatusSchema.safeParse(extensions?.epicStatus).data ?? null;
  const extraValues = {startDate, environment, epicName, epicColor, epicStatus, storyPoints};
  const initialParent = parent?.id === issue.parentId ? parent : null;
  const required = (field: string) => formRules.required(field,screen.required.includes(field));
  const label = (field: keyof typeof screenFieldLabels) => formRules.label(field,t(screenFieldLabels[field]));
  const extensionFields = issueEditFields.filter(field => assigned.has(field.id) && (field.visible?.(issue) ?? true));

  const controls: Record<string, ReactElement | false> = {
    title: <Input name="title" label={label('title')} defaultValue={formRules.text('title',issue.title)} maxLength={255} required
      data-initial-focus={currentScreen === null || undefined}/>,
    description: formRules.writable('description',required('description')) ? <IssueDescriptionField key={description.version} issue={currentIssue} label={label('description')}
      value={description.value} error={description.error} onChange={description.setValue}
      onSubmit={() => formRef.current?.requestSubmit()} required={required('description')}/> : <p>{currentIssue.description}</p>,
    typeId: <Field label={label('typeId')}>
      <select name="typeId" defaultValue={issue.typeId} required>
        {options.data && !options.data.types.some(type => type.id === issue.typeId) &&
          <option value={issue.typeId}>{issue.type.name}</option>}
        {options.data?.types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
      </select>
    </Field>,
    priorityId: <Field label={label('priorityId')}>
      <select name="priorityId" defaultValue={formRules.text('priorityId',issue.priorityId)} onChange={event=>setPriorityId(event.target.value)} required>
        {options.data && !options.data.priorities.some(priority => priority.id === issue.priorityId) &&
          <option value={issue.priorityId}>{issue.priority.name}</option>}
        {options.data?.priorities.filter(priority=>formRules.admitsOption('priorityId',priority.id,issue.priorityId)).map(priority =>
          <option key={priority.id} value={priority.id}>{formRules.optionLabel('priorityId',priority.id,priority.name)}</option>)}
      </select>
    </Field>,
    assigneeId: <>
      <Field label={label('assigneeId')}>
        <select name="assigneeId" defaultValue={formRules.text('assigneeId',issue.assigneeId)} onChange={event=>setAssigneeId(event.target.value)} required={required('assigneeId')}
          data-initial-focus={assignmentOnly || undefined}>
          {(!issue.assigneeId || unassignedEnabled) && <option value="">{t('issues.unassigned')}</option>}
          {issue.assignee && !members.items.some(member => member.userId === issue.assigneeId) &&
            <option value={issue.assignee.id}>{personLabel(issue.assignee, t)}</option>}
          {members.items.filter(member=>formRules.admitsOption('assigneeId',member.userId,issue.assigneeId)).map(member => <option key={member.userId} value={member.userId}
            disabled={member.active === false && member.userId !== issue.assigneeId}>
            {formRules.optionLabel('assigneeId',member.userId,personLabel(member, t))}</option>)}
        </select>
      </Field>
      <PageControls result={members}/>
    </>,
    securityLevelId: <Field label={label('securityLevelId')}>
      <select name="securityLevelId" defaultValue={security.data?.levelId ?? ''} required={required('securityLevelId')}>
        <option value="">{t('permissions.noLevel')}</option>
        {security.data?.level && !security.data.levels.some(level => level.id === security.data?.levelId) &&
          <option value={security.data.level.id}>{security.data.level.name}</option>}
        {security.data?.levels.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
      </select>
    </Field>,
    parentId: issueHierarchyLevel(issue.type) < (options.data?.topHierarchyLevel ?? 1) && <IssuePicker label={label('parentId')}
      value={chosenParent === undefined ? initialParent : chosenParent} onChange={setChosenParent}
      excludedId={issue.id} projectId={issue.type.subtask ? issue.projectId : undefined} hierarchyLevel={issueHierarchyLevel(issue.type) + 1}/>,
    labels: <Input name="labels" label={label('labels')} hint="issues.labelsHint" defaultValue={formRules.text('labels',issue.labels.join(', '))} required={required('labels')}/>,
    dueDate: <DateInput name="dueDate" label={label('dueDate')} defaultValue={formRules.text('dueDate',issue.dueDate)} required={required('dueDate')}/>,
    components: issue.actions.includes('components.view') && <IssueComponentPicker projectId={issue.projectId} initial={components}/>,
    startDate: <DateInput name="startDate" label={label('startDate')} defaultValue={startDate ?? ''} required={required('startDate')}/>,
    targetDates: <TargetDateInputs dates={targetDates} required={required('targetDates')}/>,
    environment: <Field label={label('environment')}>
      <textarea name="environment" rows={3} maxLength={20000} defaultValue={environment} required={required('environment')}/>
    </Field>,
    epicName: issue.type.epic && <Input name="epicName" label={label('epicName')} maxLength={255} defaultValue={epicName ?? ''} required={required('epicName')}/>,
    epicColor: issue.type.epic && <EpicColorInput name="epicColor" value={epicColor}/>,
    epicStatus: issue.type.epic && <EpicStatusInput name="epicStatus" value={epicStatus}/>,
    storyPoints: <Input name="storyPoints" label={label('storyPoints')} type="number" min="0" step="any"
      defaultValue={storyPoints ?? ''} required={required('storyPoints')}/>,
    ...Object.fromEntries(versionFields.map(field => [field, <VersionInput issue={issue} field={field} label={label(field)}/>])),
    ...Object.fromEntries(extensionFields.map(({id, Field}) => [id, <Field issue={issue} />])),
    ...Object.fromEntries(customFields.map(field => [field.id, <ModifiedValueInput rules={formRules}
      field={{...field,required:field.required || screen.required.includes(field.id)}}
      value={initial[field.id]} people={people.items} references={references} projectId={issue.projectId}/>])),
  };
  const tabs = screen.tabs.map(tab => ({...tab, fields: tab.fields.filter(field => assigned.has(field) && controls[field])}))
    .filter(tab => tab.fields.length);
  const loadError = definitions.error ?? options.error ?? security.error;
  const loading = (needsOptions && !options.data) || (needsSecurity && !security.data) ||
    (custom.length > 0 && (!definitions.loaded || (requestedMore && hasMore)));
  const readyForTitle = currentScreen === null && !assignmentOnly && !loading && !loadError;
  useLoadedTitleFocus(formRef,readyForTitle);
  const dismiss = () => {if (!task.busy) close();};

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading || loadError || task.busy || descriptionPending) return;
    const form = formRules.formData(event.currentTarget);
    const text = (field: string) => issueFormText(form, field);
    const rendered = new Set(tabs.flatMap(tab => tab.fields).filter(field=>formRules.visible(field,required(field))));
    const values: Record<string, unknown> = {};
    const patch: IssuePatch = {};
    for (const field of textFields) {
      if (!rendered.has(field)) continue;
      const value = text(field);
      values[field] = value;
      if (value !== issue[field]) patch[field] = value;
    }
    if (rendered.has('description') && description.value) {
      values.description = description.value.doc ?? description.value.text;
      Object.assign(patch, description.patch());
    }
    for (const field of nullableFields) {
      if (!rendered.has(field)) continue;
      const value = text(field) || null;
      values[field] = value;
      if (value !== issue[field]) patch[field] = value;
    }
    if (patch.assigneeId !== undefined) patch.expectedAssigneeId = issue.assigneeId;
    if (rendered.has('securityLevelId')) {
      const value = text('securityLevelId') || null;
      values.securityLevelId = value;
      if (value !== (security.data?.levelId ?? null)) patch.securityLevelId = value;
    }
    if (rendered.has('parentId')) {
      const value = chosenParent === undefined ? issue.parentId : chosenParent?.id ?? null;
      values.parentId = value;
      if (value !== issue.parentId) patch.parentId = value;
    }
    if (rendered.has('labels')) {
      const value = splitLabels(text('labels'));
      values.labels = value;
      if (changed(value, issue.labels)) patch.labels = value;
    }
    const extensionPatch: Record<string, unknown> = {};
    if (rendered.has('targetDates')) recordTargetDates(text,targetDates,values,extensionPatch);
    for (const field of extraFields) {
      if (!rendered.has(field)) continue;
      const raw = text(field);
      const value = field === 'environment' ? raw : raw.trim() || null;
      const next = field === 'storyPoints' && value !== null ? Number(value) : value;
      values[field] = next;
      if (changed(next, extraValues[field])) extensionPatch[field] = next;
    }
    recordVersionSelections(form,rendered,extensions,values,extensionPatch);
    recordExtraSelections(form,issue,rendered,components,extensionFields,values,extensionPatch);
    const submittedCustom = readFields(form);
    const customPatch = Object.fromEntries(Object.entries(submittedCustom).filter(([id, value]) => changed(value, initial[id])));
    Object.assign(values, submittedCustom);
    if (Object.keys(customPatch).length) extensionPatch.customFields = customPatch;
    if (Object.keys(extensionPatch).length) patch.extensions = extensionPatch;
    const missing = [...rendered].find(field=>(required(field) || customFields.some(fieldDef=>fieldDef.id===field && fieldDef.required))
      && !screenHasValue(values[field]));
    setRequiredField(missing);
    if (missing) return;
    if (!Object.keys(patch).length) {close(); return;}
    void task.run(async () => {await save(patch); close();});
  }

  const missingName = requiredField && (customFields.find(field => field.id === requiredField)?.name
    ?? (Object.hasOwn(screenFieldLabels, requiredField) ? label(requiredField as keyof typeof screenFieldLabels) : undefined));

  return <IssueDialog title={t(assignmentOnly ? 'issues.assignIssue' : 'screens.editIssue')} close={dismiss}>
    <form className="stack" ref={formRef} onSubmit={submit} onChange={formRules.track} onInput={() => {if (requiredField) setRequiredField(undefined);}}>
      <Notice error={loadError ?? task.error}/>
      {loading && !loadError && <Loading/>}
      {!loading && !loadError && (tabs.length
        ? <ScreenTabs tabs={tabs} keepMounted panel={tab => <div className="screen-form-controls">
          {tab.fields.map(field => <div key={field}>
            {idSchema.safeParse(field).success?controls[field]:formRules.decorate(field,controls[field],required(field))}
          </div>)}
        </div>}/>
        : <p className="muted">{t('screens.noEditableFields')}</p>)}
      <PageControls result={people}/>
      <ReferencePages result={directories}/>
      {missingName && <p className="notice" role="alert" ref={requiredNotice} tabIndex={-1}>
        {t('screens.requiredField', {name: missingName})}
      </p>}
      <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" disabled={task.busy} onClick={dismiss}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy || loading || !!loadError || descriptionPending || !tabs.length}>{t('issues.save')}</button>
      </div>
    </form>
  </IssueDialog>;
}


type TargetDates = {start:string|null;end:string|null};

function TargetDateInputs({dates,required}:{dates:TargetDates;required:boolean}) {
  const {t} = useText();
  return <>
    <DateInput name="targetStart" label={t('plans.targetStart')} defaultValue={dates.start ?? ''} required={required}/>
    <DateInput name="targetEnd" label={t('plans.targetEnd')} defaultValue={dates.end ?? ''} required={required}/>
  </>;
}

function recordTargetDates(text:(field:string) => string, expected:TargetDates,
  values:Record<string,unknown>, extensions:Record<string,unknown>,
) {
  const next = {start:text('targetStart') || null,end:text('targetEnd') || null};
  values.targetDates = next.start && next.end ? next : null;
  if (changed(next,expected)) extensions.targetDates = {...next,expected};
}

function recordVersionSelections(form:FormData,rendered:ReadonlySet<string>,current:Issue['extensions'],
  values:Record<string,unknown>,patch:Record<string,unknown>,
) {
  for (const field of versionFields) {
    if (!rendered.has(field)) continue;
    const ids = form.getAll(field).map(String);
    values[field] = ids;
    if (changed(ids, issueVersionIdsSchema.safeParse(current?.[field]).data ?? [])) patch[field] = ids;
  }
}


function editableScreenFields(screen:Pick<Screen,'tabs'>,issue:Issue,assignmentOnly?:boolean) {
  return screen.tabs.flatMap(tab => tab.fields).filter(field => {
    if (field === 'assigneeId') return issue.actions.includes('issue.assign');
    if (assignmentOnly) return false;
    if (field === 'securityLevelId') return !issue.type.subtask && issue.actions.includes('permissions.security');
    return issue.actions.includes('issue.edit') && (editableFields.has(field) || idSchema.safeParse(field).success);
  });
}

function useLoadedTitleFocus(formRef:React.RefObject<HTMLFormElement|null>,readyForTitle:boolean) {
  useLayoutEffect(() => {
    if (!readyForTitle) return;
    const form = formRef.current;
    // The title can arrive after the dialog opens while project options load.
    // Leave focus where the user moved it while waiting.
    if (form?.closest('dialog')?.querySelector('header button') === document.activeElement)
      form?.querySelector<HTMLInputElement>('[data-initial-focus]')?.focus({preventScroll: true});
  }, [readyForTitle]);
}

function recordExtraSelections(form:FormData,issue:Issue,rendered:ReadonlySet<string>,components:{id:string}[],
  extensionFields:typeof issueEditFields,values:Record<string,unknown>,extensionPatch:Record<string,unknown>,
) {
  if (rendered.has('components')) {
    const ids = readComponentSelection(form);
    values.components = ids;
    if (changed(ids, components.map(component => component.id))) extensionPatch.components = ids;
  }
  for (const {id, read} of extensionFields) {
    const {value, patch} = read(form, issue);
    values[id] = value;
    if (patch !== undefined) extensionPatch[id] = patch;
  }
}
