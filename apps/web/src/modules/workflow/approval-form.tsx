import {useState, type FormEvent} from 'react';
import type {CustomFieldDefinition, WorkflowApprovalStep, WorkflowScheme} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {groupPicker, PageControls, usesPeople, type Person} from '../customfields/values';
import {IssueDialog} from '../issues/common';
import {ApproverPicker} from './approvals';
import type {Flow, Status} from './diagram';
import {workflowFormValue} from './forms';

type Source = 'people' | 'field' | 'groups';

// Work types the flow applies to; a default flow covers every type no other flow names.
export function approvalTypeIds(flow: Flow, types: {id: string}[], scheme: WorkflowScheme) {
  return flow.typeIds.length ? flow.typeIds
    : types.filter(type => !scheme.workflows.some(item => item.typeIds.includes(type.id))).map(type => type.id);
}

export function withApproval(flow: Flow, statusId: string, step: WorkflowApprovalStep | null): Flow {
  const approvals = (flow.approvals ?? []).filter(item => item.statusId !== statusId);
  if (step) approvals.push(step);
  return {...flow, approvals};
}
type Choice = Pick<Person, 'id' | 'name'>;
function ApprovalChoices({label, choices, selected, onChange}: {
  label: string; choices: Choice[]; selected: string[]; onChange: (value: string[]) => void;
}) {
  return <fieldset className="approval-picker">
    <legend>{label}</legend>
    <div className="approval-choices">
      {choices.map(choice => {
        const checked = selected.includes(choice.id);
        return <label key={choice.id}><input type="checkbox" checked={checked} disabled={!checked && selected.length >= 100}
          onChange={event => onChange(event.target.checked ? [...selected, choice.id] : selected.filter(id => id !== choice.id))}/>
          {choice.name}</label>;
      })}
    </div>
  </fieldset>;
}

export function ApprovalForm({flow, statuses, status, projectId, fieldPath, typeIds, close, save}: {
  flow: Flow; statuses: Status[]; status: Status; projectId?: string; close: () => void;
  fieldPath: string; typeIds: string[];
  save: (step: WorkflowApprovalStep | null) => boolean;
}) {
  const {t} = useText();
  const existing = flow.approvals?.find(step => step.statusId === status.id);
  const [people, setPeople] = useState(existing?.approverIds ?? []);
  const [source, setSource] = useState<Source>(existing?.source?.kind ?? 'people');
  const [sourceField, setSourceField] = useState(existing?.source?.kind === 'field' ? existing.source.fieldId : '');
  const [groupIds, setGroups] = useState(existing?.source?.kind === 'groups' ? existing.source.groupIds : []);
  const [exclude, setExclude] = useState(existing?.exclude ?? []);
  const [quorum, setQuorum] = useState(existing?.requiredApprovals !== undefined);
  const [invalid, setInvalid] = useState(false);
  const fields = usePages<CustomFieldDefinition>(fieldPath);
  const groups = usePages<Choice>(source === 'groups' ? groupPicker(projectId) : null);
  const groupChoices = [...groups.items, ...groupIds.filter(id => !groups.items.some(group => group.id === id))
    .map(id => ({id, name: t('workflow.approvalUnavailableGroup')}))];
  const availableFields = fields.items.filter(field => !field.typeIds.length || typeIds.every(id => field.typeIds.includes(id)));
  const sourceFields = availableFields.filter(field => usesPeople(field.kind) || field.kind === 'group' || field.kind === 'groups');
  const chosenField = sourceFields.find(field => field.id === sourceField);
  const groupQuorum = source === 'groups' || (source === 'field' && (chosenField?.kind === 'group' || chosenField?.kind === 'groups'));
  const exclusionFields: Choice[] = [
    {id: 'authorId', name: t('workflow.approvalReporter')},
    {id: 'assigneeId', name: t('issues.field.assignee')},
    ...availableFields.filter(field => usesPeople(field.kind)),
  ];
  for (const id of exclude) {
    if (!exclusionFields.some(field => field.id === id)) exclusionFields.push({id, name: t('workflow.unavailableField')});
  }
  const targets = flow.transitions.filter(edge => (edge.from === status.id || edge.from === null) && edge.to !== status.id &&
    !edge.screenId && !edge.screenFields?.length && !edge.requiredFields?.length && !edge.permission &&
    !edge.onlyAssignee && !edge.onlyAuthor && !edge.subtasksDone);
  const available = statuses.filter(item => targets.some(edge => edge.to === item.id));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const step: WorkflowApprovalStep = {
      statusId: status.id, name: workflowFormValue(form, 'name').trim(), approverIds: source === 'people' ? people : [],
      approvedStatusId: workflowFormValue(form, 'approved'), declinedStatusId: workflowFormValue(form, 'declined'),
      ...(source === 'field' && {source: {kind: 'field' as const, fieldId: sourceField}}),
      ...(source === 'groups' && {source: {kind: 'groups' as const, groupIds}}),
      ...(quorum && {requiredApprovals: Number(workflowFormValue(form, 'requiredApprovals'))}),
      ...(exclude.length && {exclude}),
    };
    if (save(step)) close();
    else setInvalid(true);
  }
  return <IssueDialog close={close} title={t('workflow.approvalEdit')}>
    <form className="wf-form wf-approval-form" onSubmit={submit}>
      <p>{status.name}</p>
      {available.length < 2 && <p className="notice">{t('workflow.approvalNeedsTransitions')}</p>}
      <Input label={t('workflow.approvalFieldName')} name="name" defaultValue={existing?.name} maxLength={120} required/>
      <Field label={t('workflow.approvalSource')}>
        <select value={source} onChange={event => setSource(event.currentTarget.value as Source)}>
          {(['people', 'field', 'groups'] as const).map(mode =>
            <option key={mode} value={mode}>{t(`workflow.approvalSource.${mode}`)}</option>)}
        </select>
      </Field>
      {source === 'people' && <ApproverPicker projectId={projectId} ids={people} onChange={setPeople}/>}
      {source === 'field' && <Field label={t('workflow.approvalSourceField')}
        hint={fields.loaded && !sourceFields.length ? 'workflow.approvalNoFields' : undefined}>
        <select required value={sourceField} onChange={event => setSourceField(event.currentTarget.value)}>
          <option value="">{t('workflow.approvalChooseField')}</option>
          {sourceField && !sourceFields.some(field => field.id === sourceField) &&
            <option value={sourceField}>{t('workflow.unavailableField')}</option>}
          {sourceFields.map(field => <option value={field.id} key={field.id}>{field.name}</option>)}
        </select>
      </Field>}
      {source === 'groups' && <>
        <ApprovalChoices label={t('workflow.approvalGroups')} choices={groupChoices} selected={groupIds} onChange={setGroups}/>
        {groups.loaded && !groups.items.length && <p className="muted">{t('workflow.approvalNoGroups')}</p>}
        <PageControls result={groups} label={t('customfields.moreGroups')}/>
      </>}
      <div className="wf-pair">
        <Field label={t('workflow.approvalThreshold')}>
          <select value={quorum ? 'count' : 'all'} onChange={event => setQuorum(event.currentTarget.value === 'count')}>
            <option value="all">{t('workflow.approvalEveryone')}</option>
            <option value="count">{t('workflow.approvalQuorum')}</option>
          </select>
        </Field>
        {quorum && <Input label={t(groupQuorum ? 'workflow.approvalCountPerGroup' : 'workflow.approvalCount')} name="requiredApprovals" type="number" min={1} max={100}
          defaultValue={existing?.requiredApprovals ?? 1} required/>}
      </div>
      <ApprovalChoices label={t('workflow.approvalExclude')} choices={exclusionFields} selected={exclude} onChange={setExclude}/>
      <PageControls result={fields} label={t('workflow.approvalMoreFields')}/>
      <div className="wf-pair">
        {(['approved','declined'] as const).map(outcome => <Field key={outcome} label={t(`workflow.approvalTarget.${outcome}`)}>
          <select required name={outcome} defaultValue={existing?.[outcome === 'approved' ? 'approvedStatusId' : 'declinedStatusId'] ?? ''}>
            <option value="">{t('workflow.chooseDestination')}</option>
            {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>)}
      </div>
      {invalid && <p role="alert" className="notice error">{t('workflow.approvalInvalid')}</p>}
      <div className="wf-actions">
        {existing && <button type="button" className="text-btn danger" onClick={() => {if (save(null)) close();}}>
          {t('workflow.approvalRemove')}
        </button>}
        <button type="button" className="btn" onClick={close}>{t('workflow.cancel')}</button>
        <button type="submit" className="btn primary" disabled={available.length < 2}>{t('workflow.apply')}</button>
      </div>
    </form>
  </IssueDialog>;
}
