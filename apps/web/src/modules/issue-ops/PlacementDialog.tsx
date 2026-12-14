import {useId, useRef, useState, type FormEvent} from 'react';
import {issueHierarchyLevel, issueOpsMoveSchema, type CustomFieldDefinition, type Issue, type IssueOpsChildMapping, type IssueOptions, type IssueSearchResult, type IssueStatus, type Project} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {
  customValues, editableValue, PageControls, projectFields, readFields,
  ReferencePages, usePeople, useReferenceDirectories, usesPeople, ValueInput,
} from '../customfields/values';
import {issueFormText, issuePath, patchIssue, projectPath, useIssueMembers, useIssueOptions, useIssueProjects} from '../issues/api';
import {IssueDialog, IssuePicker, More} from '../issues/common';
import {issueCreateFields} from '../issues/extensions';

type Placement = {
  statuses: IssueStatus[];
  initialStatusId: string | null;
  securityLevels: {id: string; name: string}[];
};
const projectFieldsToMap = issueCreateFields.filter(({id}) => ['components','fixVersions','affectedVersions'].includes(id));

function mappedValues(form: FormData, moving: boolean) {
  const customFields = readFields(form);
  const fields = Object.fromEntries((moving ? projectFieldsToMap : [])
    .map(({id,read}) => [id,read(form)]).filter(([,value]) => value !== undefined));
  if (Object.keys(customFields).length) fields.customFields = customFields;
  return Object.keys(fields).length ? fields : undefined;
}

export function readChildMapping(data: FormData): IssueOpsChildMapping | undefined {
  const typeId = issueFormText(data,'typeId') || undefined;
  const statusId = issueFormText(data,'statusId') || undefined;
  const priorityId = issueFormText(data,'priorityId') || undefined;
  const extensions = mappedValues(data,true);
  if (typeId || statusId || priorityId || extensions) return {typeId,statusId,priorityId,extensions};
}

type Kind = 'move' | 'changeType' | 'convertToIssue' | 'convertToSubtask';

function usePlacement(projectId: string | undefined, typeId: string | undefined) {
  return useResource<Placement>(projectId && typeId
    ? projectPath(projectId) + '/issue-ops/placement?' + new URLSearchParams({typeId})
    : null);
}

export function IssuePlacementDialog({issue, mode, close, changed}: {
  issue: Issue; mode: Kind; close: () => void; changed: (issue: Issue) => void;
}) {
  const {t} = useText();
  const moving = mode === 'move';
  const {projectVersion} = useSession();
  const projects = useIssueProjects(projectVersion, moving);
  const destinations = projects.items.filter(project => project.id !== issue.projectId && project.actions.includes('issue.create'));
  const [destination, setDestination] = useState('');
  const projectId = moving ? destination || undefined : issue.projectId;
  const current = useResource<Project>(!moving ? projectPath(issue.projectId) : null);
  const project = moving ? destinations.find(({id}) => id === projectId) : current.data;
  const options = useIssueOptions(projectId);
  const [type, setType] = useState('');
  const typeChoices = options.data?.types.filter(target => {
    if (moving) return target.epic === issue.type.epic && target.subtask === issue.type.subtask;
    if (mode === 'convertToSubtask') return target.subtask;
    if (mode === 'convertToIssue') return !target.epic && !target.subtask;
    return target.id !== issue.typeId && target.subtask === issue.type.subtask;
  }) ?? [];
  const defaultType = moving && typeChoices.find(target => target.catalogueId === issue.type.catalogueId);
  const selected = typeChoices.find(({id}) => id === type) || defaultType || undefined;
  const placement = usePlacement(projectId, selected?.id);
  const [parent, setParent] = useState<IssueSearchResult | null>(null);
  const members = useIssueMembers(moving && project?.actions.includes('issue.assign') ? projectId : undefined);
  const children = usePages<IssueSearchResult>(moving && !issue.type.epic && !issue.type.subtask ? issuePath(issue.key) + '/subtasks' : null);
  const forms = useRef(new Map<string, HTMLFormElement>());
  const task = useTask();
  const rootForm = useId();
  const needsParent = !!selected?.subtask && (moving || !issue.type.subtask);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !placement.data || !projectId || needsParent && !parent || task.busy) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => issueFormText(data,name);
    const extensions = mappedValues(data,moving);
    const statusId = field('statusId') || undefined;
    const priorityId = field('priorityId') || undefined;
    const level = field('securityLevelId');
    const assignee = field('assigneeId');
    const parentId = moving || selected.epic || selected.subtask !== issue.type.subtask
      ? parent?.id ?? null : parent?.id;
    const subtasks: Record<string, unknown> = {};
    for (const [id,form] of forms.current) {
      if (!form.reportValidity()) return;
      const mapping = readChildMapping(new FormData(form));
      if (mapping) subtasks[id] = mapping;
    }
    void task.run(async () => {
      const update = {typeId:selected.id, parentId, statusId, priorityId, extensions};
      const result = moving
        ? await send<Issue>(issuePath(issue.key) + '/move','POST',issueOpsMoveSchema,{
          ...update, projectId,
          securityLevelId: level === 'none' ? null : level || undefined,
          assigneeId: assignee === 'retain' ? issue.assigneeId : assignee === 'unassigned' ? null : assignee || undefined,
          subtasks: Object.keys(subtasks).length ? subtasks : undefined,
        })
        : await patchIssue(issue.key,update);
      changed(result);
      close();
    });
  }
  return <IssueDialog title={t(`issue-ops.${mode}`)} close={() => {if (!task.busy) close();}}>
    <div className="stack ops-form">
      <form className="stack" id={rootForm} onSubmit={submit}>
        {moving && <>
          <Field label={t('issue-ops.transferTarget')}><select value={destination} data-initial-focus onChange={event => {
            setDestination(event.target.value); setType(''); setParent(null);
          }} required>
            <option value="">{t('issues.chooseProject')}</option>
            {destinations.map(row => <option key={row.id} value={row.id}>{t('issue-ops.projectChoice',{name:row.name,key:row.key})}</option>)}
          </select></Field>
          {projects.hasMore && <More busy={projects.busy} more={projects.more}/>}
          {!projects.loaded && !projects.error && <Loading/>}
          <Notice error={projects.error}/>
        </>}
        {projectId && options.data && <>
          <Field label={t('issues.field.type')}><select value={selected?.id ?? ''} required data-initial-focus={!moving || undefined}
            onChange={event => {setType(event.target.value); setParent(null);}}>
            <option value="">{t('issue-ops.chooseType')}</option>
            {typeChoices.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
          </select></Field>
          {selected && issueHierarchyLevel(selected) < (options.data.topHierarchyLevel ?? 1) && (moving || needsParent) && <IssuePicker
            key={projectId + selected.id} label={t('issues.field.parent')} value={parent} onChange={setParent}
            projectId={selected.subtask ? projectId : undefined} excludedId={issue.id} hierarchyLevel={issueHierarchyLevel(selected) + 1}/>}
          {selected && !placement.data && !placement.error && <Loading/>}
          {placement.data && selected && <>
            <StatusMapping key={selected.id} placement={placement.data} defaultStatusId={issue.statusId}/>
            <PriorityMapping key={projectId} options={options.data} moving={moving} current={issue.priorityId}/>
            {moving && project?.actions.includes('permissions.security') && <Field label={t('issue-ops.level')}><select name="securityLevelId" defaultValue="">
              <option value="">{t(selected.subtask ? 'issue-ops.levelInherit' : 'issue-ops.levelDefault')}</option>
              <option value="none">{t('issue-ops.levelNone')}</option>
              {placement.data.securityLevels.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
            </select></Field>}
            {moving && project?.actions.includes('issue.assign') && <>
              <Field label={t('issues.field.assignee')}><select name="assigneeId" defaultValue="">
                <option value="">{t('issue-ops.matchAssignee')}</option>
                <option value="unassigned">{t('issues.unassigned')}</option>
                {issue.assignee && members.items.some(({userId,active}) => userId === issue.assigneeId && active !== false) &&
                  <option value="retain">{t('issue-ops.retainAssignee')}</option>}
                {members.items.filter(({active}) => active !== false).map(person => <option key={person.userId} value={person.userId}>
                  {personLabel(person,t)}
                </option>)}
              </select></Field>
              {members.hasMore && <More busy={members.busy} more={members.more}/>}
              <Notice error={members.error}/>
            </>}
            {project && <>
              {moving && <ProjectMapping key={project.id + selected.id} project={project} options={options.data} typeId={selected.id}/>}
              <CustomMapping key={project.id + selected.id + 'custom'} project={project} typeId={selected.id} issue={issue}/>
            </>}
          </>}
        </>}
        {projectId && !options.data && !options.error && <Loading/>}
        <Notice error={current.error ?? options.error ?? placement.error}/>
      </form>
      {moving && project && options.data && (children.items.length > 0 || children.error) && <section className="ops-child-mappings">
        <h3>{t('issue-ops.childrenMapping')}</h3>
        <p className="muted">{t('issue-ops.childrenMappingHint')}</p>
        {children.items.map(child => <ChildMapping key={project.id + child.id} project={project} child={child}
          options={options.data!} bind={form => {
            if (form) forms.current.set(child.id,form);
            else forms.current.delete(child.id);
          }}/>)}
        <Notice error={children.error}/>
        {children.hasMore && <More busy={children.busy} more={children.more}/>}
      </section>}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end ops-placement-footer">
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" form={rootForm}
          disabled={task.busy || !selected || !placement.data || needsParent && !parent}>
          {t(moving ? 'issue-ops.move' : 'issues.save')}
        </button>
      </div>
    </div>
  </IssueDialog>;
}

function StatusMapping({placement, defaultStatusId}: {placement: Placement; defaultStatusId?: string}) {
  const {t} = useText();
  const initial = placement.statuses.some(({id}) => id === defaultStatusId) ? defaultStatusId : '';
  return <Field label={t('issues.field.status')} hint="issue-ops.transferStatusHint">
    <select name="statusId" defaultValue={initial}>
      <option value="">{t('issue-ops.defaultStatus')}</option>
      {placement.statuses.map(status => <option key={status.id} value={status.id}>{status.name}</option>)}
    </select>
  </Field>;
}

function PriorityMapping({options, moving, current}: {options: IssueOptions; moving: boolean; current?: string}) {
  const {t} = useText();
  return <Field label={t('issues.field.priority')}><select name="priorityId" defaultValue={current ?? ''}>
    {moving && <option value="">{t('issue-ops.defaultPriority')}</option>}
    {options.priorities.map(priority => <option key={priority.id} value={priority.id}>{priority.name}</option>)}
  </select></Field>;
}

export function ChildMapping({project, child, options, bind}: {
  project: Project; child: IssueSearchResult; options: IssueOptions; bind: (node: HTMLFormElement | null) => void;
}) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const [typeId, setTypeId] = useState('');
  const placement = usePlacement(project.id,typeId);
  const source = useResource<Issue>(open ? issuePath(child.key) : null);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><code>{child.key}</code> {child.title}</summary>
    <form className="stack" ref={bind} onSubmit={event => event.preventDefault()}>
      <Field label={t('issues.field.type')}><select name="typeId" value={typeId} onChange={event => setTypeId(event.target.value)}>
        <option value="">{t('issue-ops.chooseType')}</option>
        {options.types.filter(({subtask}) => subtask).map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
      </select></Field>
      <PriorityMapping options={options} moving/>
      <Notice error={placement.error}/>
      {typeId && !placement.data && !placement.error && <Loading/>}
      {placement.data && <>
        <StatusMapping key={typeId} placement={placement.data}/>
        <ProjectMapping key={typeId + 'project'} project={project} options={options} typeId={typeId}/>
        <CustomMapping key={typeId} project={project} typeId={typeId} issue={source.data}/>
      </>}
    </form>
  </details>;
}

function ProjectMapping({project, options, typeId}: {project: Project; options: IssueOptions; typeId: string}) {
  const {t} = useText();
  const [open,setOpen] = useState(false);
  return <details className="ops-map-fields" onToggle={event => setOpen(open || event.currentTarget.open)}>
    <summary>{t('issue-ops.mapProjectFields')}</summary>
    {open && <div className="stack">
      {projectFieldsToMap.map(({id,Field}) => <Field key={id} project={project} options={options} typeId={typeId}/>)}
    </div>}
  </details>;
}

function CustomMapping({project, typeId, issue}: {project: Project; typeId: string; issue?: Issue}) {
  const {t} = useText();
  const [enabled, setEnabled] = useState(false);
  const fields = usePages<CustomFieldDefinition>(enabled ? projectFields(project.id) + '?typeId=' + encodeURIComponent(typeId) : null);
  const editable = fields.items.filter(field => editableValue(field.kind));
  const kinds = editable.map(field => field.kind);
  const people = usePeople(project.id,kinds.some(usesPeople));
  const directories = useReferenceDirectories(project.id,kinds,project.actions.includes('permissions.manage'));
  const values = customValues(issue?.extensions);
  return <div className="ops-map-fields">
    <label className="ops-check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)}/>
      {t('issue-ops.mapFields')}
    </label>
    {enabled && <div className="stack">
      {!fields.loaded && !fields.error && <Loading/>}
      {fields.loaded && !editable.length && <p className="muted">{t('issue-ops.noFields')}</p>}
      {editable.map(field => <ValueInput key={field.id} field={field} value={values[field.id] ?? field.defaultValue}
        people={people.items} references={directories.references} projectId={project.id}/>)}
      <PageControls result={people}/><ReferencePages result={directories}/>
      {fields.hasMore && <More busy={fields.busy} more={fields.more}/>}
      <Notice error={fields.error}/>
    </div>}
  </div>;
}
