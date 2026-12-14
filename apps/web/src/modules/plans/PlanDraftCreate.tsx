import {useState, type FormEvent} from 'react';
import {
  issueHierarchyLevel, planDraftCreateSchema,
  type IssueSearchResult, type Plan, type PlanDraftCreateResult, type PlanScenario, type PlanWorkItem,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {useResource, useTask} from '../../ui/hooks';
import {useSiteFeature} from '../admin-settings/presentation';
import {issueFormText, useIssueOptions} from '../issues/api';
import {IssueDialog, IssuePicker} from '../issues/common';
import type {NamedTarget} from '../query/FilterSharing';
import {ActionRow, planUrl} from './PlanSettings';

type ProjectChoice = NamedTarget & {key?: string};
type DraftOptions = {projects:ProjectChoice[];sprints:NamedTarget[]};

export function usePlanDraftOptions(planId:string, scenarioId:string, projectId?:string | null, itemId?:string) {
  const query = new URLSearchParams({scenarioId,...(projectId && {projectId}),...(itemId && {itemId})});
  return useResource<DraftOptions>(projectId === null ? null : planUrl(planId) + '/draft-options?' + query);
}

export function DraftSprintField({sprints,value,current,onChange}: {
  sprints:NamedTarget[];value:string;current?:NamedTarget;onChange:(id:string) => void;
}) {
  const {t} = useText();
  const options = current && !sprints.some(({id}) => id === current.id) ? [current,...sprints] : sprints;
  return <Field label={t('plans.sprint')}><select value={value} onChange={({target}) => onChange(target.value)}>
    <option value="">{t('plans.noSprint')}</option>
    {options.map(sprint => <option key={sprint.id} value={sprint.id}>{sprint.name}</option>)}
  </select></Field>;
}

export function PlanDraftCreateDialog({plan,scenario,parent,close,updated}: {
  plan:Plan;scenario:PlanScenario;parent?:PlanWorkItem;close:() => void;updated:(version:number) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const subtasksEnabled = useSiteFeature('subtasks');
  const targets = usePlanDraftOptions(plan.id,scenario.id);
  const [projectChoice,setProjectChoice] = useState<string>();
  const projects = targets.data?.projects ?? [];
  const projectId = projectChoice ?? projects.find(({id}) => id === parent?.projectId)?.id ?? projects[0]?.id;
  const options = useIssueOptions(projectId);
  const sprints = usePlanDraftOptions(plan.id,scenario.id,projectId ?? null);
  const [typeChoice,setTypeChoice] = useState('');
  const [parentChoice,setParent] = useState<IssueSearchResult | null>(parent ?? null);
  const [sprint,setSprint] = useState('');
  const [start,setStart] = useState('');
  const [end,setEnd] = useState('');
  const types = options.data?.types.filter(type => (subtasksEnabled || !type.subtask) &&
    (!parent || issueHierarchyLevel(type) === parent.level - 1)) ?? [];
  const type = types.find(({id}) => id === typeChoice) ?? types.find(({isDefault}) => isDefault) ?? types[0];
  const level = type === undefined ? undefined : issueHierarchyLevel(type);
  const canPickParent = level !== undefined && level < (options.data?.topHierarchyLevel ?? 1);
  const missingParent = !!type?.subtask && (!parentChoice || parentChoice.projectId !== projectId);
  const busy = task.busy || (!!projectId && !options.data && !options.error);
  const dismiss = () => {if (!task.busy) close();};

  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!type || !projectId || busy || missingParent) return;
    const form = new FormData(event.currentTarget);
    void task.run(async () => {
      const path = planUrl(plan.id) + '/scenarios/' + encodeURIComponent(scenario.id) + '/drafts/create';
      const result = await send<PlanDraftCreateResult>(path,'POST',planDraftCreateSchema,{
        version:scenario.version,projectId,
        issue:{
          title:issueFormText(form,'title'),typeId:type.id,
          ...(canPickParent && parentChoice && {parentId:parentChoice.id}),
          ...((start || end) && {extensions:{targetDates:{start:start || null,end:end || null}}}),
        },
        ...(!type.subtask && sprint && {sprintId:sprint}),
      });
      updated(result.version);
      close();
    });
  }

  return <IssueDialog title={t('plans.createWorkDraft')} close={dismiss}>
    <form className="stack" onSubmit={submit}>
      <Input label={t('issues.field.title')} name="title" maxLength={255} required data-initial-focus/>
      <div className="plans-form-grid">
        <Field label={t('plans.project')}><select value={projectId ?? ''} disabled={!projects.length}
          onChange={({target}) => {setProjectChoice(target.value);setTypeChoice('');setSprint('');if (!parent) setParent(null);}}>
          {!projects.length && <option value="">{t('plans.choose')}</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></Field>
        <Field label={t('plans.type')}><select value={type?.id ?? ''} disabled={!types.length}
          onChange={({target}) => {setTypeChoice(target.value);if (!parent) setParent(null);}}>
          {!types.length && <option value="">{t('plans.choose')}</option>}
          {types.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select></Field>
      </div>
      {parent && <p className="muted">{t('plans.draftChildOf',{key:parent.key,title:parent.title})}</p>}
      {!parent && canPickParent && <IssuePicker key={type?.id} label={t('issues.field.parent')} value={parentChoice}
        onChange={setParent} projectId={type?.subtask ? projectId : undefined} hierarchyLevel={level + 1}/>}
      {type && !type.subtask && !!sprints.data?.sprints.length &&
        <DraftSprintField sprints={sprints.data.sprints} value={sprint} onChange={setSprint}/>}
      <div className="plans-form-grid">
        <DateInput name="start" label={t('plans.targetStart')} value={start} onValueChange={setStart} max={end || undefined}/>
        <DateInput name="end" label={t('plans.targetEnd')} value={end} onValueChange={setEnd} min={start || undefined}/>
      </div>
      {!targets.data && !targets.error && <Loading/>}
      {targets.data && !projects.length && <p className="muted">{t('plans.noDraftProjects')}</p>}
      {options.data && !types.length && <p className="muted">{t('plans.noDraftTypes')}</p>}
      {missingParent && <p className="muted">{t('plans.draftParentRequired')}</p>}
      <Notice error={task.error ?? targets.error ?? options.error ?? sprints.error}/>
      <ActionRow close={dismiss} busy={task.busy} disabled={busy || !type || missingParent} action={t('plans.applyDraft')}/>
    </form>
  </IssueDialog>;
}
