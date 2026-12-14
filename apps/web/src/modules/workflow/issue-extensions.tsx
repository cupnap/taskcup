import {useEffect, useRef, type FormEvent, type ReactNode} from 'react';
import {workflowCoreFields, type CustomFieldDefinition, type IssuePatch} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import {usePages, useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {customValues, editableField, ModifiedValueInput, PeoplePages, projectFields, readFields, ReferencePages, usePeople,
  useReferenceDirectories, usesPeople, ValueDisplay, withStoredGroupNames} from '../customfields/values';
import {issueFormText, splitLabels, useIssueOptions} from '../issues/api';
import {IssueDialog} from '../issues/common';
import type {IssueWebExtensions, TransitionScreenProps} from '../issues/extensions';
import {ScreenTabs} from '../screens/issue-ui';
import {resolutionLabel} from './resolution-label';
import {IssueDescriptionField, useIssueDescriptionForm} from '../issues/description-form';
import {usePluginFormRules} from '../plugin-host/FormRules';
import {IssueApprovals} from './approvals';

const coreFields = new Set<string>(workflowCoreFields);

export function TransitionDialog({issue, status, screen, save, close, context, renderError}: TransitionScreenProps & {
  context?: ReactNode;
  renderError?: (code: string | undefined) => ReactNode;
}) {
  const {t} = useText();
  const task = useTask();
  const form = useRef<HTMLFormElement>(null);
  const fields = [...new Set(screen.fields)];
  const usesDescription = fields.includes('description');
  const description = useIssueDescriptionForm(issue, usesDescription);
  const descriptionPending = usesDescription && !description.value;
  const custom = fields.filter((id) => !coreFields.has(id));
  const catalog = usePages<CustomFieldDefinition>(custom.length ? projectFields(issue.projectId) + '?typeId=' + issue.typeId : null);
  const byId = new Map(catalog.items.map((field) => [field.id, field]));
  const missing = custom.some((id) => !byId.has(id));
  const {busy, hasMore, more, error} = catalog;
  useEffect(() => {
    if (missing && hasMore && !busy && !error) more();
  }, [missing, hasMore, busy, error, more]);
  const usesOptions = fields.includes('priorityId') || fields.includes('resolutionId');
  const options = useIssueOptions(usesOptions ? issue.projectId : undefined);
  const people = usePeople(issue.projectId, fields.includes('assigneeId') || custom.some((id) => {
    const field = byId.get(id);
    return field && usesPeople(field.kind);
  }));
  const directories = useReferenceDirectories(issue.projectId, custom.flatMap((id) => {
    const field = byId.get(id);
    return field ? [field.kind] : [];
  }), issue.actions.includes('permissions.manage'));
  const references = withStoredGroupNames(directories.references,issue.extensions);
  const current = customValues(issue.extensions);
  const formRules=usePluginFormRules({view:'transition',projectId:issue.projectId,issueId:issue.id,issueTypeId:issue.typeId},{
    ...current,title:issue.title,description:description.value?.doc??description.value?.text,priorityId:issue.priorityId,
    assigneeId:issue.assigneeId,dueDate:issue.dueDate,labels:issue.labels.join(', '),resolutionId:issue.resolution?.id,
  });
  const loadError = error ?? options.error ?? (missing && catalog.loaded && !hasMore ? 'WORKFLOW_FIELD_CONTEXT' : undefined);
  const loading = missing || (usesOptions && !options.data);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading || task.busy || descriptionPending) return;
    // Visual editors are not form controls, so the browser cannot point at an empty required one.
    const emptyRequired = [...event.currentTarget.querySelectorAll<HTMLElement>('[contenteditable="true"][aria-required="true"]')]
      .find(element => !element.textContent?.trim() && !element.querySelector('img,video,.rt-mention,[data-type]'));
    if (emptyRequired) {
      emptyRequired.focus();
      return;
    }
    const data = formRules.formData(event.currentTarget);
    const descriptionPatch = usesDescription ? description.patch() : {};
    const patch: IssuePatch = {statusId: status.id, ...descriptionPatch};
    for (const key of workflowCoreFields) {
      if (key === 'description' || !data.has(key)) continue;
      const value = issueFormText(data, key);
      if (key === 'labels') {
        const labels = splitLabels(value);
        if (JSON.stringify(labels) !== JSON.stringify(issue.labels)) patch.labels = labels;
      } else if (key === 'assigneeId' || key === 'dueDate') {
        if ((value || null) !== issue[key]) patch[key] = value || null;
      } else if (key === 'resolutionId') {
        if ((value || null) !== (issue.resolution?.id ?? null)) patch.resolutionId = value || null;
      } else if (value !== issue[key]) {
        patch[key] = value;
      }
    }
    const values = Object.fromEntries(Object.entries(readFields(data)).filter(([id, value]) =>
      JSON.stringify(value) !== JSON.stringify(current[id] ?? null)));
    if (Object.keys(values).length) patch.extensions = {customFields: values};
    void task.run(async () => {await save(patch); close();});
  }

  function control(id: string) {
    const baseline = screen.required.includes(id);
    const field = byId.get(id);
    if (field) {
      if (!editableField(field)) return <div key={id} className="field">
        <strong>{field.name}</strong>
        <ValueDisplay kind={field.kind} options={field.options} value={current[id]} renderer={field.renderer} pluginType={field.pluginType}/>
      </div>;
      return <ModifiedValueInput key={id} rules={formRules} field={{...field,required:baseline || field.required}}
        value={current[id]} people={people.items} references={references} projectId={issue.projectId}/>;
    }
    return <div key={id}>{formRules.decorate(id,renderCore(id,formRules.required(id,baseline)),baseline)}</div>;
  }

  function renderCore(id:string,required:boolean) {
    const key = workflowCoreFields.find((key) => key === id);
    if (!key) return null;
    const labelKey = key === 'priorityId' ? 'issues.field.priority'
      : key === 'assigneeId' ? 'issues.field.assignee'
      : key === 'resolutionId' ? 'workflow.resolution'
      : `issues.field.${key}` as const;
    const label = formRules.label(key,t(labelKey)) + (required ? ' *' : '');
    const props = {name: key, required};
    switch (key) {
      case 'description':
        return formRules.writable(key,required)
          ? <IssueDescriptionField key={id + ':' + description.version} issue={issue} label={label} value={description.value} error={description.error}
            onChange={description.setValue} onSubmit={() => form.current?.requestSubmit()} required={required}/>
          : <p>{issue.description}</p>;
      case 'priorityId':
        return <Field key={id} label={label}><select {...props} defaultValue={formRules.text(key,issue.priorityId)}>
          {options.data?.priorities.filter(priority=>formRules.admitsOption(key,priority.id,issue.priorityId))
            .map(priority=><option key={priority.id} value={priority.id}>{formRules.optionLabel(key,priority.id,priority.name)}</option>)}
        </select></Field>;
      case 'resolutionId': {
        const available = options.data?.resolutions ?? [];
        const current = issue.resolution?.id ?? (required ? available.find(choice => choice.isDefault)?.id : undefined);
        return <Field key={id} label={label}><select {...props} defaultValue={formRules.text(key,current)}>
          <option value="">{t('issues.none')}</option>
          {available.filter(choice=>formRules.admitsOption(key,choice.id,current)).map(choice =>
            <option key={choice.id} value={choice.id}>{formRules.optionLabel(key,choice.id,resolutionLabel(choice, t))}</option>)}
        </select></Field>;
      }
      case 'assigneeId':
        return <Field key={id} label={label}><select {...props} defaultValue={formRules.text(key,issue.assigneeId)}>
          <option value="">{t('issues.unassigned')}</option>
          {issue.assignee && !people.items.some((p) => p.id === issue.assigneeId) &&
            <option value={issue.assignee.id}>{personLabel(issue.assignee, t)}</option>}
          {people.items.filter(person=>formRules.admitsOption(key,person.id,issue.assigneeId)).map((p) => (
            <option key={p.id} value={p.id} disabled={p.active === false && p.id !== issue.assigneeId}>{formRules.optionLabel(key,p.id,personLabel(p,t))}</option>
          ))}
        </select></Field>;
      case 'title':
        return <Input key={id} label={label} {...props} required maxLength={255} defaultValue={formRules.text(key,issue.title)}/>;
      case 'dueDate':
        return <DateInput key={id} label={label} {...props} defaultValue={formRules.text(key,issue.dueDate)}/>;
      case 'labels':
        return <Input key={id} label={label} {...props} hint="issues.labelsHint" defaultValue={formRules.text(key,issue.labels.join(', '))}/>;
    }
  }

  return <IssueDialog title={screen.name} close={close}>
    <form ref={form} className="issue-create-body" onSubmit={submit} onChange={formRules.track}>
      {context}
      {loadError ? <Notice error={loadError}/> : loading ? <Loading/> : screen.tabs?.length
        ? <ScreenTabs tabs={screen.tabs} panel={tab => <div className="screen-form-controls">{tab.fields.map(control)}</div>} keepMounted />
        : fields.map(control)}
      <PeoplePages result={people}/><ReferencePages result={directories}/>
      {renderError?.(task.error) ?? <Notice error={task.error}/>}
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={loading || !!loadError || task.busy || descriptionPending}>{status.name}</button>
      </div>
    </form>
  </IssueDialog>;
}

export default {
  transitionScreen: TransitionDialog,
  detailFields: [{id: 'workflow.approvals', order: 75, Field: IssueApprovals, retainOnRefresh: true}],
} satisfies IssueWebExtensions;
