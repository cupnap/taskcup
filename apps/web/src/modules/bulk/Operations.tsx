import {useId, useMemo, useRef, useState, type FormEvent, type ReactNode} from 'react';
import {
  issueHierarchyLevel, type BulkOperation, type IssueOpsChildMapping, type IssueOpsMove, type IssueOptions, type IssueSearchResult, type IssueStatus,
  type IssueTransition, type Project,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages, useResource} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {customValues} from '../customfields/values';
import {issueFormText, issuePath, projectPath, useIssueMembers, useIssueOptions} from '../issues/api';
import {IssuePicker, More} from '../issues/common';
import {ChildMapping, readChildMapping} from '../issue-ops/PlacementDialog';
import {screenHasValue} from '../screens/issue-ui';
import {BulkFields, readBulkFields} from './Fields';
import {readBulkCollections} from './Collections';
import type {BulkPreviewItem} from './api';
import {optionText, summarizeFields, type BulkReviewLine} from './Review';

type Change = (operation:BulkOperation, selection?:BulkPreviewItem[], lines?:BulkReviewLine[]) => void;
type TransitionGroup = {key:string; issues:BulkPreviewItem[]};

export function TransitionParameters({items, change, back, notify}: {
  items:BulkPreviewItem[]; change:Change;back:()=>void;notify:ReactNode;
}) {
  const text = useText();
  const {t,number} = text;
  const groups = useMemo(() => {
    const groups = new Map<string,BulkPreviewItem[]>();
    for (const issue of items) {
      const key = [issue.projectId,issue.typeId,issue.statusId].join('/');
      const group = groups.get(key) ?? [];
      group.push(issue);
      groups.set(key,group);
    }
    return [...groups].map(([key,issues]) => ({key,issues}));
  },[items]);
  const forms = useRef(new Map<string,HTMLFormElement>());
  const [choices,setChoices] = useState(new Map<string,string>());
  const [invalid,setInvalid] = useState<string>();
  function next() {
    const mapped = [];
    const review:BulkReviewLine[] = [];
    for (const group of groups) {
      const statusId = choices.get(group.key);
      const form = forms.current.get(group.key);
      if (!statusId || !form) continue;
      if (form.querySelector('[data-bulk-fields-pending]')) return;
      if (!form.checkValidity()) {
        const detail = form.closest('details');
        if (detail) detail.open = true;
        form.reportValidity();
        return;
      }
      const fields = readBulkFields(new FormData(form));
      const values: Record<string,unknown> = {...fields,...fields.extensions,...customValues(fields.extensions)};
      const missing = [...form.querySelectorAll<HTMLElement>('[data-bulk-required]')].find(field =>
        !screenHasValue(values[field.dataset.bulkRequired!]));
      if (missing) {
        const detail = form.closest('details');
        if (detail) detail.open = true;
        setInvalid(group.key);
        missing.querySelector<HTMLElement>('[contenteditable=true],input:not([type=hidden]),select,textarea')?.focus();
        return;
      }
      mapped.push({issues:group.issues,statusId,...(Object.keys(fields).length && {fields})});
      const choice = optionText(form,'bulk.statusId');
      if (choice) {
        let label = t('bulk.transition');
        if (groups.length > 1) label = t('bulk.groupAnchor',{key:group.issues[0]!.key,count:number(group.issues.length)});
        review.push({label, value: choice});
      }
      review.push(...summarizeFields(form,fields,text));
    }
    // Use the most common transition as the default and submit only the configured groups.
    mapped.sort((first,next) => next.issues.length-first.issues.length);
    const [first,...others] = mapped;
    if (!first) return;
    const overrides: NonNullable<Extract<BulkOperation,{kind:'transition'}>['overrides']> = {};
    for (const {issues,statusId,fields} of others) {
      for (const {id} of issues) overrides[id] = {statusId,fields};
    }
    change({kind:'transition',statusId:first.statusId,fields:first.fields,...(others.length && {overrides})},
      mapped.flatMap(group => group.issues),review);
  }
  return <>
    {groups.length > 1 && <p className="muted">{t('bulk.configureGroups')}</p>}
    <div className="bulk-groups">
      {groups.map((group,index) => <TransitionForm key={group.key} group={group} first={index === 0} bind={form => {
        if (form) forms.current.set(group.key,form);
        else forms.current.delete(group.key);
      }} value={choices.get(group.key) ?? ''} change={id => {
        setInvalid(undefined);
        setChoices(current => new Map(current).set(group.key,id));
      }} invalid={invalid === group.key} clearError={() => setInvalid(undefined)}
      submit={next} showGroup={groups.length > 1}/>)}
    </div>
    {notify}
    <ParameterFooter back={back} next={next} disabled={![...choices.values()].some(Boolean)} />
  </>;
}

function TransitionForm({group, bind, value, change, submit, showGroup,first,invalid,clearError}: {
  group:TransitionGroup;bind:(form:HTMLFormElement|null)=>void;value:string;change:(id:string)=>void;submit:()=>void;
  showGroup:boolean;first:boolean;invalid:boolean;clearError:()=>void;
}) {
  const {t,number} = useText();
  const source = group.issues[0]!;
  const [loaded,setLoaded] = useState(first);
  const transitions = useResource<IssueTransition[]>(loaded ? issuePath(source.key) + '/transitions' : null);
  const choice = transitions.data?.find(({id}) => id === value);
  const form = loaded && <form ref={bind} className="bulk-group" onInput={clearError} onSubmit={event => {event.preventDefault(); submit();}}>
    {transitions.data?.length ? <Field label={t('bulk.transition')}>
      <select name="bulk.statusId" value={value} onChange={event => change(event.target.value)}>
        <option value="">{t(showGroup ? 'bulk.groupSkip' : 'bulk.selectFieldValue')}</option>
        {transitions.data.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Field> : transitions.data ? <p className="muted">{t('bulk.noTransition')}</p> : !transitions.error && <Loading />}
    <Notice error={transitions.error} />
    {invalid && <p className="notice error" role="alert">{t('bulk.requiredTransitionFields')}</p>}
    {choice?.screen && <section className="bulk-transition-screen">
      <h3>{choice.screen.name}</h3>
      <BulkFields key={choice.id} projectId={source.projectId} typeId={source.typeId}
        only={choice.screen.fields} required={choice.screen.required} transition />
    </section>}
  </form>;
  if (!showGroup) return form;
  return <details className="bulk-transition-group" open={first || undefined} onToggle={event => {
    if (event.currentTarget.open) setLoaded(true);
  }}>
    <summary>{t('bulk.groupAnchor',{key:source.key,count:number(group.issues.length)})}
      {value && <small>{choice?.name}</small>}
    </summary>
    {form}
  </details>;
}

export function EditParameters({items,projects,change,back,notify}: {
  items:BulkPreviewItem[]; projects:Project[]; change:Change;back:()=>void;notify:ReactNode;
}) {
  const text = useText();
  const {t} = text;
  const first = items[0]!;
  const contexts = [...new Set(items.map(({projectId}) => projectId))];
  const [projectId,setProjectId] = useState(first.projectId);
  const source = items.find(item => item.projectId === projectId) ?? first;
  const [invalid,setInvalid] = useState<string>();
  return <form className="bulk-parameters" onInput={() => setInvalid(undefined)} onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (form.querySelector('[data-bulk-fields-pending]')) return;
    const data = new FormData(form);
    const fields = readBulkFields(data);
    const selection = readBulkCollections(form,data,text);
    if (selection.missing !== undefined) {
      setInvalid(t('bulk.collectionMissing',{field:selection.missing}));
      return;
    }
    const {collections,lines} = selection;
    const hasFields = Object.keys(fields).length > 0;
    if (!hasFields && !lines.length) {
      setInvalid(t('bulk.noChanges'));
      return;
    }
    change({kind:'edit',fields:hasFields ? fields : undefined,collections:lines.length ? collections : undefined},
      undefined,[...summarizeFields(form,fields,text),...lines]);
  }}>
    <p className="muted">{t('bulk.allFieldHint')}</p>
    {contexts.length > 1 && <Field label={t('bulk.useProjectOptions')} hint="bulk.projectOptionsHint">
      <select value={projectId} onChange={event => setProjectId(event.target.value)}>
        {contexts.map(id => <option key={id} value={id}>{projects.find(project => project.id === id)?.name ??
          items.find(item => item.projectId === id)?.key.split('-')[0]}</option>)}
      </select>
    </Field>}
    <BulkFields key={projectId} projectId={projectId} typeId={source.typeId} collectionIssueKey={source.key} />
    {invalid && <p className="notice error" role="alert">{invalid}</p>}
    {notify}
    <ParameterFooter back={back} />
  </form>;
}

type Placement = {statuses:IssueStatus[];initialStatusId:string;securityLevels:{id:string;name:string}[]};

export function MoveParameters({items, projects, moreProjects, setDestination, change, back, notify}: {
  items:BulkPreviewItem[];projects:Project[];moreProjects:ReactNode;setDestination:(id:string)=>void;change:Change;back:()=>void;notify:ReactNode;
}) {
  const {t} = useText();
  const [projectId,setProjectId] = useState('');
  const [typeId,setTypeId] = useState('');
  const [parent,setParent] = useState<IssueSearchResult|null>(null);
  const [mapped,setMapped] = useState<BulkPreviewItem[]>([]);
  const subtaskForms = useRef(new Map<string,Map<string,HTMLFormElement>>());
  const formId = useId();
  const bind = (root:string,child:string,form:HTMLFormElement|null) => {
    const current = subtaskForms.current.get(root) ?? new Map<string,HTMLFormElement>();
    if (form) {
      current.set(child,form);
      subtaskForms.current.set(root,current);
    } else {
      current.delete(child);
      if (!current.size) subtaskForms.current.delete(root);
    }
  };
  const target = projects.find(project => project.id === projectId);
  const options = useIssueOptions(projectId || undefined);
  const chosenType = options.data?.types.find(type => type.id === typeId);
  const placement = useResource<Placement>(target && chosenType ? projectPath(target.id) + '/issue-ops/placement?' +
    new URLSearchParams({typeId}) : null);
  const members = useIssueMembers(target?.actions.includes('issue.assign') ? target.id : undefined);
  const canContinue = !!target && !!chosenType && !!placement.data && (!chosenType.subtask || !!parent);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canContinue) return;
    const data = new FormData(event.currentTarget);
    const pick = (field:string) => issueFormText(data,field);
    const assignee = pick('assigned');
    const securityLevel = pick('level');
    const destination:IssueOpsMove = {
      projectId,typeId,parentId:parent?.id ?? null,
      statusId:pick('statusId') || undefined,
      priorityId:pick('priority') || undefined,
      assigneeId:assignee === 'unassigned' ? null : assignee || undefined,
      securityLevelId:securityLevel === 'none' ? null : securityLevel || undefined,
      extensions:readBulkFields(data).extensions,
    };
    const overrides: Record<string, IssueOpsMove> = {};
    for (const [root,forms] of subtaskForms.current) {
      const subtasks:Record<string,IssueOpsChildMapping> = {};
      for (const [id,form] of forms) {
        if (!form.reportValidity()) return;
        const value = readChildMapping(new FormData(form));
        if (value) subtasks[id] = value;
      }
      if (Object.keys(subtasks).length) overrides[root] = {...destination,subtasks};
    }
    const review:BulkReviewLine[] = [
      {label:t('issue-ops.transferTarget'),value:target.name},
      {label:t('issues.field.type'),value:chosenType.name},
    ];
    const status = optionText(event.currentTarget,'statusId');
    if (status) review.push({label:t('issues.field.status'),value:status});
    if (parent) review.push({label:t('issues.field.parent'),value:parent.key});
    if (Object.keys(overrides).length) review.push({label:t('issue-ops.childrenMapping'),value:t('bulk.applySubtaskMappings')});
    change({kind:'move',destination,...(Object.keys(overrides).length && {overrides})},undefined,review);
  }
  return <div className="bulk-parameters">
  <form className="bulk-parameters" id={formId} onSubmit={submit}>
    <p className="muted">{t('bulk.selectDestination')}</p>
    <Field label={t('issue-ops.transferTarget')}>
      <select value={projectId} onChange={event => {
        const id = event.target.value;
        setProjectId(id); setDestination(id); setTypeId(''); setParent(null); setMapped([]);
      }}>
        <option value="">{t('issues.chooseProject')}</option>
        {projects.filter(project => !project.archived && project.actions.includes('issue.create')).map(({id,name}) =>
          <option key={id} value={id}>{name}</option>)}
      </select>
    </Field>
    {moreProjects}
    {target && options.data && <Field label={t('issues.field.type')}>
      <select value={typeId} onChange={event => {setTypeId(event.target.value);setParent(null);}}>
        <option value="">{t('issue-ops.chooseType')}</option>
        {options.data.types.map(({id,name}) => <option value={id} key={id}>{name}</option>)}
      </select>
    </Field>}
    {target && chosenType && issueHierarchyLevel(chosenType) < (options.data?.topHierarchyLevel ?? 1) &&
      <IssuePicker label={t('issues.field.parent')} projectId={target.id} hierarchyLevel={issueHierarchyLevel(chosenType)+1}
        value={parent} onChange={setParent} />}
    {placement.data && target && <>
      <Field label={t('issues.field.status')}><select name="statusId" defaultValue="">
        <option value="">{t('issue-ops.defaultStatus')}</option>
        {placement.data.statuses.map(({id,name}) => <option value={id} key={id}>{name}</option>)}
      </select></Field>
      <Field label={t('issues.field.priority')}><select name="priority" defaultValue="">
        <option value="">{t('issue-ops.defaultPriority')}</option>
        {options.data?.priorities.map(({id,name}) => <option value={id} key={id}>{name}</option>)}
      </select></Field>
      {target.actions.includes('issue.assign') && <Field label={t('issues.field.assignee')}><select name="assigned" defaultValue="">
        <option value="">{t('issue-ops.matchAssignee')}</option>
        <option value="unassigned">{t('issues.unassigned')}</option>
        {members.items.filter(({active}) => active !== false).map(person =>
          <option key={person.userId} value={person.userId}>{personLabel(person,t)}</option>)}
      </select></Field>}
      {members.hasMore && <More busy={members.busy} more={members.more} />}
      {target.actions.includes('permissions.security') && !chosenType?.subtask && <Field label={t('issue-ops.level')}>
        <select name="level">
          <option value="">{t('issue-ops.levelDefault')}</option>
          <option value="none">{t('issue-ops.levelNone')}</option>
          {placement.data.securityLevels.map(({id,name}) => <option value={id} key={id}>{name}</option>)}
        </select>
      </Field>}
      <details className="bulk-mapping">
        <summary>{t('issue-ops.mapProjectFields')}</summary>
        <BulkFields key={target.id + typeId} projectId={target.id} typeId={typeId} extensionsOnly />
      </details>
    </>}
    {(target && !options.data && !options.error || chosenType && !placement.data && !placement.error) && <Loading />}
    <Notice error={options.error ?? placement.error ?? members.error} />
    {notify}
  </form>
  {target && options.data && chosenType && !chosenType.subtask && items.some(item => item.projectId !== target.id) &&
    <details className="bulk-mapping">
      <summary>{t('issue-ops.childrenMapping')}</summary>
      <p className="muted">{t('issue-ops.childrenMappingHint')}</p>
      <Field label={t('bulk.mapSubtasks')}>
        <select value="" onChange={event => {
          const selected = items.find(({id}) => id === event.target.value);
          if (selected) setMapped([...mapped,selected]);
        }}>
          <option value="">{t('bulk.selectFieldValue')}</option>
          {items.filter(item => item.projectId !== target.id && !mapped.some(({id}) => id === item.id))
            .map(item => <option key={item.id} value={item.id}>{item.key} {item.title}</option>)}
        </select>
      </Field>
      {mapped.map(root => <MoveSubtasks key={target.id+root.id} project={target} options={options.data!} root={root} bind={bind} />)}
    </details>}
    <ParameterFooter back={back} disabled={!canContinue} form={formId} />
  </div>;
}

function MoveSubtasks({project,options,root,bind}: {
  project:Project; options:IssueOptions; root:BulkPreviewItem; bind:(root:string,child:string,form:HTMLFormElement|null)=>void;
}) {
  const {t} = useText();
  const children = usePages<IssueSearchResult>(issuePath(root.key) + '/subtasks');
  return <section className="bulk-group">
    <h3>{root.key}</h3>
    {!children.loaded && !children.error && <Loading />}
    {children.loaded && !children.items.length && <p className="muted">{t('bulk.noSubtasks')}</p>}
    {children.items.map(child => <ChildMapping key={child.id} project={project} options={options} child={child}
      bind={form => bind(root.id,child.id,form)} />)}
    {children.hasMore && <More busy={children.busy} more={children.more} />}
    <Notice error={children.error} />
  </section>;
}

export function ParameterFooter({back,next,disabled,form}: {back:()=>void;next?:()=>void;disabled?:boolean;form?:string}) {
  const {t} = useText();
  return <div className="bulk-footer">
    <button type="button" className="btn" onClick={back}>{t('bulk.back')}</button>
    <button type={next ? 'button' : 'submit'} className="btn primary" onClick={next} disabled={disabled} form={form}>{t('bulk.next')}</button>
  </div>;
}
