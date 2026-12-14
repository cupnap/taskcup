import {useCallback, useEffect, useRef, useState} from 'react';
import {
  planDraftCommitSchema, type IssueSearchResult, type Plan, type PlanDraftPatch, type PlanDraftReviewItem, type PlanDraftReview,
  type PlanScenario, type PlanWorkItem,
} from '@taskcup/shared';
import {get, send} from '../../client';
import {useText} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText} from '../issues/api';
import {IssueDialog, IssuePicker, More} from '../issues/common';
import {TargetPicker, type NamedTarget} from '../query/FilterSharing';
import {DraftSprintField, usePlanDraftOptions} from './PlanDraftCreate';
import {ActionRow} from './PlanSettings';
import {draftPath, stage} from './plan-drafts';

type DraftItem = PlanWorkItem & {parentKey?:string|null;parentTitle?:string|null};

export function DateDraftDialog({plan,scenario,item,proposed,close,updated}: {
  plan:Plan; scenario:PlanScenario; item:DraftItem; proposed?:PlanWorkItem['targetDates'];
  close:() => void; updated:(scenario:PlanScenario) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  const title = t('plans.editDates',{key:item.key});
  const [start,setStart] = useState((proposed ?? item.targetDates).start ?? '');
  const [end,setEnd] = useState((proposed ?? item.targetDates).end ?? '');
  const [assignee,setAssignee] = useState<NamedTarget | undefined>(item.assigneeId && item.assignee ? {id:item.assigneeId,name:item.assignee} : undefined);
  const [team,setTeam] = useState<NamedTarget | undefined>(item.teamId && item.team ? {id:item.teamId,name:item.team} : undefined);
  const [points,setPoints] = useState(item.estimate == null ? '' : String(item.estimate));
  const [hours,setHours] = useState(item.originalEstimate == null ? '' : String(item.originalEstimate / 3600));
  const [versions,setVersions] = useState(item.releases);
  const [selectedVersion,setSelectedVersion] = useState<NamedTarget>();
  const [showFields,setShowFields] = useState(false);
  const [showPlacement,setShowPlacement] = useState(false);
  const [parent,setParent] = useState<IssueSearchResult | null>(item.parentId ? {
    id:item.parentId,key:item.parentKey ?? '',title:item.parentTitle ?? t('plans.unavailable'),projectId:item.projectId,
  } : null);
  const [sprint,setSprint] = useState(item.sprintId ?? '');
  const sprintOptions = usePlanDraftOptions(plan.id,scenario.id,showPlacement && item.level >= 0 ? item.projectId : null,item.id);
  const estimate = points === '' ? null : Number(points);
  const seconds = hours === '' ? null : Math.round(Number(hours) * 3600);
  const dateChanged = start !== (item.targetDates.start ?? '') || end !== (item.targetDates.end ?? '');
  const assignmentChanged = (assignee?.id ?? null) !== item.assigneeId;
  const teamChanged = (team?.id ?? null) !== item.teamId;
  const pointsChanged = estimate !== item.estimate;
  const hoursChanged = seconds !== item.originalEstimate;
  const parentChanged = (parent?.id ?? null) !== item.parentId;
  const sprintChanged = sprint !== (item.sprintId ?? '');
  const versionsChanged = versions.map(value => value.id).join(',') !== item.releases.map(value => value.id).join(',');
  const changed = dateChanged || assignmentChanged || teamChanged || pointsChanged || hoursChanged ||
    versionsChanged || parentChanged || sprintChanged;
  const missingParent = item.level < 0 && !parent && parentChanged;
  return <IssueDialog title={title} close={dismiss}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (!changed || task.busy || missingParent) return;
      const form = new FormData(event.currentTarget);
      const patch: PlanDraftPatch = {
        ...(dateChanged && {targetDates:{start:issueFormText(form,'start') || null,end:issueFormText(form,'end') || null}}),
        ...(assignmentChanged && {assigneeId:assignee?.id ?? null}), ...(teamChanged && {team:team?.id ?? null}),
        ...(pointsChanged && {storyPoints:estimate}), ...(hoursChanged && {originalEstimate:seconds}),
        ...(versionsChanged && {fixVersions:versions.map(({id}) => id)}),
        ...(parentChanged && {parentId:parent?.id ?? null}), ...(sprintChanged && {sprintId:sprint || null}),
      };
      void task.run(async () => {
        updated(await stage(plan,scenario,[{issueId:item.id,revision:item.revision,patch}]));
        close();
      });
    }}>
      <p className="muted">{item.title}</p>
      <div className="plans-form-grid">
        <DateInput name="start" label={t('plans.targetStart')} value={start} onValueChange={setStart} max={end || undefined} autoFocus/>
        <DateInput name="end" label={t('plans.targetEnd')} value={end} onValueChange={setEnd} min={start || undefined}/>
      </div>
      <details className="plans-settings-details" onToggle={event => setShowPlacement(event.currentTarget.open)}>
        <summary>{t(item.level < 0 ? 'issues.field.parent' : 'plans.draftPlacement')}</summary>
        {showPlacement && <div className="stack">
          <div className="plans-form-grid">
            <IssuePicker label={t('issues.field.parent')} value={parent} onChange={setParent} excludedId={item.id}
              projectId={item.level < 0 ? item.projectId : undefined} hierarchyLevel={item.level + 1}/>
            {item.level >= 0 && sprintOptions.data && (!!sprintOptions.data.sprints.length || !!item.sprintId) &&
              <DraftSprintField sprints={sprintOptions.data.sprints} value={sprint} onChange={setSprint}
                current={item.sprintId && item.sprint ? {id:item.sprintId,name:item.sprint} : undefined}/>}
          </div>
          {item.level >= 0 && !sprintOptions.data && !sprintOptions.error && <Loading/>}
          {missingParent && <p className="muted">{t('plans.draftParentRequired')}</p>}
        </div>}
      </details>
      <details className="plans-settings-details" onToggle={event => setShowFields(event.currentTarget.open)}>
        <summary>{t('plans.moreDraftFields')}</summary>
        {showFields && <div className="stack">
          <div className="plans-form-grid">
            <Input label={t('plans.points')} type="number" min={0} step="any" value={points} onChange={({target}) => setPoints(target.value)}/>
            <Input label={t('plans.estimatedHours')} type="number" min={0} max={596523} step="any" value={hours} onChange={({target}) => setHours(target.value)}/>
            <TargetPicker path="/query/filter-people" label={t('plans.assignee')} value={assignee} change={setAssignee} searchable/>
            <TargetPicker path="/teams" label={t('plans.team')} value={team} change={setTeam} searchable/>
          </div>
          {versions.length > 0 && <ul className="plans-settings-rows">
            {versions.map(version => <li key={version.id}><span>{version.name}</span>
              <button type="button" className="icon-btn" aria-label={t('plans.removeEntry',{name:version.name})}
                onClick={() => setVersions(versions.filter(({id}) => id !== version.id))}><Icon name="close"/></button>
            </li>)}
          </ul>}
          <TargetPicker path={'/projects/' + encodeURIComponent(item.projectId) + '/versions/options'}
            label={t('plans.projectVersions')} value={selectedVersion} change={setSelectedVersion}/>
          <button className="btn plans-secondary" type="button"
            disabled={!selectedVersion || versions.some(({id}) => id === selectedVersion.id)} onClick={() => {
              if (!selectedVersion) return;
              setVersions([...versions,selectedVersion]);setSelectedVersion(undefined);
            }}><Icon name="plus"/>{t('plans.addVersion')}</button>
        </div>}
      </details>
      <Notice error={task.error ?? sprintOptions.error}/>
      <ActionRow close={dismiss} busy={task.busy} action={t('plans.applyDraft')} disabled={!changed || missingParent}/>
    </form>
  </IssueDialog>;
}

const draftFields = [
  'plans.targetStart','plans.targetEnd','plans.estimate','plans.estimatedHours','plans.team','plans.assignee','plans.releases',
  'issues.field.parent','plans.sprint',
] as const;

function ReviewValues({before,patch,references}: Pick<PlanDraftReviewItem,'before'|'patch'|'references'>) {
  const {t, dateOnly, number} = useText();
  const date = (value: string | null | undefined) => value ? dateOnly(value) : t('plans.unspecified');
  const estimate = (value: number | null | undefined) => value == null ? t('plans.unspecified') : number(value);
  const reference = (value:NonNullable<PlanDraftReviewItem['references']>['parentId']) =>
    value ? [value.before ?? t('plans.unspecified'),value.after ?? t('plans.unspecified')] : [];
  const values = [
    patch.targetDates?.start !== undefined && [date(before.targetDates?.start),date(patch.targetDates.start)],
    patch.targetDates?.end !== undefined && [date(before.targetDates?.end),date(patch.targetDates.end)],
    patch.storyPoints !== undefined && [estimate(before.storyPoints),estimate(patch.storyPoints)],
    patch.originalEstimate !== undefined && [
      estimate(before.originalEstimate == null ? null : before.originalEstimate / 3600),
      estimate(patch.originalEstimate == null ? null : patch.originalEstimate / 3600),
    ],
    patch.team !== undefined && [],
    patch.assigneeId !== undefined && [],
    patch.fixVersions !== undefined && [],
    patch.parentId !== undefined && reference(references?.parentId),
    patch.sprintId !== undefined && reference(references?.sprintId),
  ];
  if (!values.some(Boolean)) return null;
  return <ul className="plans-review-diff">{values.map((pair,index) => pair ? <li key={index}>
    <span>{t(draftFields[index]!)}</span>
    {pair.length > 0 && <>{pair[0]} <Icon name="arrow"/> <strong>{pair[1]}</strong></>}
  </li> : null)}</ul>;
}

export function ReviewDialog({plan,scenario,close,updated}: {
  plan:Plan; scenario:PlanScenario; close:() => void; updated:(version:number) => void;
}) {
  const {t} = useText();
  const [drafts,setDrafts] = useState<PlanDraftReview>();
  const [selected,setSelected] = useState(new Set<string>());
  const task = useTask();
  const load = useTask();
  const help = useRef<HTMLParagraphElement>(null);
  const {run:runLoad} = load;
  const path = draftPath(plan.id,scenario.id);
  const read = useCallback((cursor?:string) => runLoad(async () => {
    const data = await get<PlanDraftReview>(path + '?' + new URLSearchParams({limit:'50',...(cursor && {cursor})}));
    setDrafts(previous => ({
      ...data,items:cursor && previous?.version === data.version ? [...previous.items,...data.items] : data.items,
    }));
    if (!cursor) setSelected(new Set());
  }),[path,runLoad]);
  useEffect(() => {void read();},[read]);
  const dismiss = () => {if (!task.busy) close();};
  const canApply = (item:PlanDraftReviewItem) => !item.outsidePlan && !item.conflict && item.canEdit;
  const chosen = drafts?.items.filter(item => canApply(item) && selected.has(item.issueId)).map(item => item.issueId) ?? [];
  function discard(item:PlanDraftReviewItem) {
    if (!drafts) return;
    void task.run(async () => {
      const result = await stage(plan,{...scenario,version:drafts.version},[{issueId:item.issueId,revision:item.revision,patch:null}]);
      updated(result.version);
      await read();
      help.current?.focus();
    });
  }
  return <IssueDialog title={t('plans.review')} close={dismiss}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (!drafts || !chosen.length || task.busy) return;
      void task.run(async () => {
        const result = await send<{version:number}>(path + '/commit','POST',planDraftCommitSchema,{version:drafts.version,issueIds:chosen});
        updated(result.version);
        close();
      });
    }}>
      <p ref={help} tabIndex={-1} className="muted">{t('plans.reviewHelp')}</p>
      {!drafts && !load.error && <Loading/>}
      {drafts && !drafts.items.length && <p>{t('plans.reviewEmpty')}</p>}
      {drafts && drafts.items.length > 0 && <ul className="plans-review-list">
        {drafts.items.map(item => <li key={item.issueId}>
          <label className="plans-review-item">
            <input type="checkbox" aria-label={item.draftKind === 'create' ? item.title : item.key} checked={selected.has(item.issueId)}
              disabled={!canApply(item) || task.busy || (chosen.length >= 50 && !selected.has(item.issueId))} onChange={({target}) => setSelected(previous => {
                const next = new Set(previous);
                if (target.checked) next.add(item.issueId);
                else next.delete(item.issueId);
                return next;
              })}/>
            <strong>{item.draftKind === 'create' ? t('plans.newWorkDraft') : item.key}</strong><span>{item.title}</span>
          </label>
          {item.author && <p className="muted plans-review-author">{t('plans.reviewAuthor',{name:item.author.name})}</p>}
          <ReviewValues before={item.before} patch={item.patch} references={item.references}/>
          <div className="plans-review-footer">
            {item.outsidePlan ? <p className="plans-warning">{t('plans.reviewOutsidePlan')}</p>
              : item.conflict ? <p className="plans-warning">{t('plans.reviewConflict')}</p>
              : !item.canEdit && <p className="muted">{t('plans.reviewReadonly')}</p>}
            <button type="button" className="btn plans-secondary" disabled={task.busy || load.busy}
              onClick={() => discard(item)}>{t('plans.discard')}</button>
          </div>
        </li>)}
      </ul>}
      {drafts?.nextCursor && <More busy={load.busy} more={() => {void read(drafts.nextCursor!);}}/>}
      <Notice error={task.error ?? load.error}/>
      {(task.error === 'CONFLICT' || task.error === 'PLAN_ISSUE_CONFLICT' || task.error === 'PLAN_DRAFT_UNAVAILABLE') &&
        <button className="btn plans-secondary" type="button" onClick={() => {task.clear();void read();}}>{t('plans.refresh')}</button>}
      <ActionRow close={dismiss} busy={task.busy} disabled={!chosen.length || load.busy} action={t('plans.applyToIssues')}/>
    </form>
  </IssueDialog>;
}
