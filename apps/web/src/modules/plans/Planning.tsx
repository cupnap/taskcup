import {useState, type FormEvent, type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import {
  planPlanningInputSchema, type IssueSearchResult, type Plan, type PlanAllocation, type PlanCapacity,
  type PlanIteration, type PlanPlanning, type PlanPlanningInput, type PlanRelease, type PlanTeam, type PlanWorkItem, type Sprint,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {newId} from '../../ui/id';
import {issueFormText, issuePage} from '../issues/api';
import {IssueDialog, IssuePicker, More} from '../issues/common';
import {TargetPicker, type NamedTarget} from '../query/FilterSharing';
import {ActionRow, planUrl} from './PlanSettings';
import {draftLabel} from './work-presentation';

type Collections = 'teams' | 'iterations' | 'allocations' | 'releases';
type EditRequest = {[K in Collections]: {key:K; value?:PlanPlanning[K][number]}}[Collections];
const addLabels = {
  teams:'plans.addTeam',iterations:'plans.addIteration',allocations:'plans.addAllocation',releases:'plans.addRelease',
} as const;
const editLabels = {
  teams:'plans.team',iterations:'plans.iteration',allocations:'plans.allocation',releases:'plans.release',
} as const;

const now = () => new Date().toISOString().slice(0,10);
const inputText = (form:FormData, name:string) => issueFormText(form,name).trim();
const fieldNumber = (form:FormData, name:string) => Number(inputText(form,name));
const selectedId = (form:FormData, name:string) => inputText(form,name) || null;
const amountKeys = {points:'plans.pointsAmount',hours:'plans.hoursAmount',days:'plans.daysAmount'} as const;

function Select({label,name,items,initial,required = false,change}: {
  label:string; name:string; items:NamedTarget[]; initial?:string | null; required?:boolean; change?:(id:string) => void;
}) {
  const {t} = useText();
  return <Field label={label}><select name={name} defaultValue={initial ?? ''} required={required}
    onChange={({target}) => change?.(target.value)}>
    <option value="">{t(required ? 'plans.choose' : 'plans.none')}</option>
    {items.map(({id,name:option}) => <option key={id} value={id}>{option}</option>)}
  </select></Field>;
}

function MutationDialog({title,close,task,save,remove,children,valid = true}: {
  title:string; close:() => void; task:ReturnType<typeof useTask>;
  save:(form:FormData) => void; remove?:() => void; children:ReactNode; valid?:boolean;
}) {
  const {t} = useText();
  const [confirm,setConfirm] = useState(false);
  const dismiss = () => {if (!task.busy) close();};
  return <IssueDialog title={title} close={dismiss}>
    <form className="stack" onSubmit={(event:FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (task.busy) return;
      if (confirm) remove?.();
      else if (valid) save(new FormData(event.currentTarget));
    }}>
      {confirm ? <p>{t('plans.deleteResource')}</p> : children}
      <Notice error={task.error}/>
      <div className="plans-settings-actions">
        {remove && !confirm && <button className="btn danger" type="button" disabled={task.busy} onClick={() => setConfirm(true)}>
          {t('plans.remove')}</button>}
        <ActionRow close={confirm ? () => setConfirm(false) : dismiss} busy={task.busy}
          action={t(confirm ? 'plans.remove' : 'plans.save')} disabled={!confirm && !valid} danger={confirm}/>
      </div>
    </form>
  </IssueDialog>;
}

function linkChanges(parentId:string, original:string[] = [], current:string[]) {
  const previous = new Set(original);
  const retained = new Set(current);
  const ids = original.filter(id => !retained.has(id));
  return {added:current.filter(id => !previous.has(id)),removed:ids.length ? [{parentId,ids}] : undefined};
}

function useEditResources({plan,model,updated,close}: {
  plan:Plan; model:PlanPlanning; updated:(model:PlanPlanning)=>void; close:()=>void;
}) {
  const task = useTask();
  function run<K extends Collections>(key:K, id:string, next?:PlanPlanning[K][number], links?:PlanPlanningInput['removed']) {
    void task.run(async () => {
      const input:PlanPlanningInput = {
        version:model.version, teams:[], iterations:[], allocations:[], releases:[],
        [key]:next ? [next] : [], removed:next ? links : {[key]:[id]},
      };
      // The input schema checks the parent of each submitted child.
      const allocation = input.allocations[0];
      if (allocation) input.iterations = model.iterations.filter(row => row.id === allocation.iterationId);
      const iteration = input.iterations[0];
      if (iteration) input.teams = model.teams.filter(row => row.id === iteration.teamId)
        .map(row => ({...row,issueIds:[]}));
      const saved = await send<PlanPlanning>(planUrl(plan.id) + '/planning','PUT',planPlanningInputSchema,input);
      updated(saved);
      close();
    });
  }
  return {task,run};
}
type EditorProps = {plan:Plan; model:PlanPlanning; items:PlanWorkItem[]; updated:(model:PlanPlanning)=>void; close:()=>void};

function WorkAssignments({ids,items,change}: {ids:string[];items:PlanWorkItem[];change:(ids:string[])=>void}) {
  const {t} = useText();
  const [issue,setIssue] = useState<IssueSearchResult|null>(null);
  const [names,setNames] = useState<Record<string,string>>({});
  const labels = new Map(items.map(item => [item.id,item.key]));
  return <fieldset className="plans-fieldset">
    <legend>{t('plans.linkedItems')}</legend>
    {!!ids.length && <ul className="plans-settings-rows">{ids.map(id => {
      const label = labels.get(id) ?? names[id] ?? t('plans.workItem');
      return <li key={id}><span>{label}</span><button type="button" className="icon-btn"
        aria-label={t('plans.removeEntry',{name:label})} onClick={() => change(ids.filter(entry => entry !== id))}><Icon name="close"/></button></li>;
    })}</ul>}
    <IssuePicker label={t('plans.findLinkedItem')} value={issue} onChange={setIssue}/>
    <button type="button" className="btn plans-secondary" disabled={!issue || ids.includes(issue.id)} onClick={() => {
      if (!issue) return;
      setNames(current => ({...current,[issue.id]:issue.key}));
      change([...ids,issue.id]);
      setIssue(null);
    }}><Icon name="plus"/>{t('plans.addLinkedItem')}</button>
  </fieldset>;
}

function TeamEditor({value, ...props}: EditorProps & {value?:PlanTeam}) {
  const {t} = useText();
  const {task,run} = useEditResources(props);
  const [team,setTeam] = useState<NamedTarget>();
  const [linked,setLinked] = useState(!!value?.teamId);
  const [board,setBoard] = useState<NamedTarget>();
  const [linkBoard,setLinkBoard] = useState(!!value?.boardId);
  const [issueIds,setIssueIds] = useState(value?.issueIds ?? []);
  const selectedTeam = team?.id ?? value?.teamId ?? null;
  const selectedBoard = board?.id ?? value?.boardId ?? null;
  return <MutationDialog title={t(value ? 'plans.team' : 'plans.addTeam')} close={props.close} task={task}
    remove={value ? () => run('teams',value.id) : undefined} valid={(!linked || !!selectedTeam) && (!linkBoard || !!selectedBoard)}
    save={form => {
      const id = value?.id ?? newId();
      const issues = linkChanges(id,value?.issueIds,issueIds);
      run('teams',id,{id,name:inputText(form,'name'),teamId:linked ? selectedTeam : null,boardId:linkBoard ? selectedBoard : null,issueIds:issues.added,
        unit:inputText(form,'unit') === 'hours' ? 'hours' : 'points',capacity:fieldNumber(form,'capacity'),
        members:fieldNumber(form,'members'),iterationDays:fieldNumber(form,'iterationDays')},
        {teamIssues:issues.removed});
    }}>
    <Input name="name" label={t('plans.team')} defaultValue={value?.name} required maxLength={120} data-initial-focus/>
    <label className="plans-check"><input type="checkbox" checked={linked} onChange={({target}) => setLinked(target.checked)}/>{t('plans.sharedTeam')}</label>
    {linked && <TargetPicker path="/teams" label={t('plans.sharedTeam')} value={team} change={setTeam} searchable/>}
    <label className="plans-check"><input type="checkbox" checked={linkBoard} onChange={({target}) => setLinkBoard(target.checked)}/>{t('plans.linkBoard')}</label>
    {linkBoard && <TargetPicker path="/boards" label={t('plans.board')} value={board} change={setBoard}/>}
    <div className="plans-form-grid">
      <Field label={t('plans.unit')}><select name="unit" defaultValue={value?.unit ?? 'points'}>
        <option value="points">{t('plans.points')}</option><option value="hours">{t('plans.hours')}</option>
      </select></Field>
      <Input name="capacity" label={t('plans.capacityLimit')} type="number" min={0} step="any" max={1_000_000} required defaultValue={value?.capacity ?? 20}/>
      <Input name="members" label={t('plans.members')} type="number" min={1} max={10_000} required defaultValue={value?.members ?? 1}/>
      <Input name="iterationDays" label={t('plans.iterationDays')} type="number" min={1} max={365} required defaultValue={value?.iterationDays ?? 14}/>
    </div>
    <WorkAssignments ids={issueIds} items={props.items} change={setIssueIds}/>
  </MutationDialog>;
}

function IterationEditor({value, ...props}: EditorProps & {value?:PlanIteration}) {
  const {t} = useText();
  const {task,run} = useEditResources(props);
  const [teamId,setTeamId] = useState(value?.teamId ?? props.model.teams[0]?.id ?? '');
  const [sprintId,setSprintId] = useState(value?.sprintId ?? '');
  const [name,setName] = useState(value?.name ?? '');
  const [start,setStart] = useState(value?.start ?? now());
  const [end,setEnd] = useState(value?.end ?? '');
  const boardId = props.model.teams.find(team => team.id === teamId)?.boardId;
  const sprints = usePages<Sprint>(boardId ? '/boards/' + encodeURIComponent(boardId) + '/sprints' : null);
  return <MutationDialog title={t(value ? 'plans.iteration' : 'plans.addIteration')} close={props.close} task={task}
    valid={!!teamId} remove={value ? () => run('iterations',value.id) : undefined} save={form => {
      const id = value?.id ?? newId();
      run('iterations',id,{id,teamId,sprintId:sprintId || null,name:inputText(form,'name'),start:inputText(form,'start'),
        end:inputText(form,'end'),capacity:inputText(form,'capacity') ? fieldNumber(form,'capacity') : null});
    }}>
    <Select label={t('plans.team')} name="team" items={props.model.teams} initial={teamId} required change={id => {setTeamId(id);setSprintId('');}}/>
    {boardId && <><Field label={t('plans.sprint')}><select value={sprintId} onChange={({target}) => {
      setSprintId(target.value);
      const sprint = sprints.items.find(({id}) => id === target.value);
      if (sprint) {
        setName(sprint.name);
        setStart(sprint.startDate?.slice(0,10) ?? start);
        setEnd(sprint.endDate?.slice(0,10) ?? end);
      }
    }}>
      <option value="">{t('plans.none')}</option>
      {sprints.items.map(({id,name:sprint}) => <option value={id} key={id}>{sprint}</option>)}
    </select></Field>
    {sprints.hasMore && <More busy={sprints.busy} more={sprints.more}/>}<Notice error={sprints.error}/></>}
    <Input label={t('plans.shortName')} name="name" value={name} onChange={({target}) => setName(target.value)} required maxLength={120} data-initial-focus/>
    <div className="plans-form-grid">
      <DateInput name="start" label={t('plans.targetStart')} value={start} onValueChange={setStart} max={end || undefined} required/>
      <DateInput name="end" label={t('plans.targetEnd')} value={end} onValueChange={setEnd} min={start || undefined} required/>
      <Input name="capacity" label={t('plans.capacityLimit')} type="number" min={0} step="any" max={1_000_000} defaultValue={value?.capacity ?? undefined}/>
    </div>
  </MutationDialog>;
}

function AllocationEditor({value, ...props}: EditorProps & {value?:PlanAllocation}) {
  const {t} = useText();
  const {task,run} = useEditResources(props);
  const [kind,setKind] = useState<PlanAllocation['kind']>(value?.kind ?? 'ktlo');
  const [unit,setUnit] = useState<PlanAllocation['unit']>(value?.unit ?? 'hours');
  const [person,setPerson] = useState<NamedTarget | undefined>(props.model.people?.find(({id}) => id === value?.personId));
  const [issue,setIssue] = useState<IssueSearchResult|null>(null);
  const personId = person?.id ?? value?.personId;
  const issueId = issue?.id ?? value?.issueId;
  return <MutationDialog title={t(value ? 'plans.allocation' : 'plans.addAllocation')} close={props.close} task={task}
    valid={!!personId && (kind !== 'epic' || !!issueId)}
    remove={value ? () => run('allocations',value.id) : undefined} save={form => {
      if (!personId) return;
      const id = value?.id ?? newId();
      run('allocations',id,{id,kind,unit,personId,iterationId:inputText(form,'iteration'),
        issueId:kind === 'epic' ? issueId ?? null : null,amount:fieldNumber(form,'amount')});
    }}>
    <Select label={t('plans.iteration')} name="iteration" items={props.model.iterations} initial={value?.iterationId} required/>
    <TargetPicker path="/query/filter-people" label={t('plans.person')} value={person} change={setPerson} searchable/>
    <Field label={t('plans.allocation')}><select value={kind} onChange={({target}) => setKind(target.value as PlanAllocation['kind'])}>
      {(['epic','leave','ktlo'] as const).map(key => <option value={key} key={key}>{t(`plans.${key}`)}</option>)}
    </select></Field>
    {kind === 'epic' && <IssuePicker label={t('plans.epic')} value={issue} onChange={setIssue} hierarchyLevel={1}/>}
    <div className="plans-form-grid">
      <Field label={t('plans.unit')}><select value={unit} onChange={({target}) => setUnit(target.value as PlanAllocation['unit'])}>
        {(['hours','days','percent'] as const).map(key => <option value={key} key={key}>{t(`plans.${key}`)}</option>)}
      </select></Field>
      <Input label={t('plans.amount')} name="amount" type="number" min={0.01} max={unit === 'percent' ? 100 : 1_000_000} step="any" defaultValue={value?.amount} required/>
    </div>
  </MutationDialog>;
}

function ReleaseEditor({value, ...props}: EditorProps & {value?:PlanRelease}) {
  const {t} = useText();
  const {task,run} = useEditResources(props);
  const [project,setProject] = useState<NamedTarget>();
  const [version,setVersion] = useState<NamedTarget>();
  const [ids,setIds] = useState(value?.versionIds ?? []);
  const [names,setNames] = useState<Record<string,string>>(() => Object.fromEntries((props.model.versions ?? [])
    .map(version => [version.id,t('plans.detailLabel',{name:version.projectKey,detail:version.name})])));
  const [issueIds,setIssueIds] = useState(value?.issueIds ?? []);
  const [start,setStart] = useState(value?.start ?? '');
  const [end,setEnd] = useState(value?.end ?? '');
  return <MutationDialog title={t(value ? 'plans.release' : 'plans.addRelease')} close={props.close} task={task}
    remove={value ? () => run('releases',value.id) : undefined} save={form => {
      const id = value?.id ?? newId();
      const versions = linkChanges(id,value?.versionIds,ids);
      const issues = linkChanges(id,value?.issueIds,issueIds);
      run('releases',id,{id,name:inputText(form,'name'),start:selectedId(form,'start'),end:selectedId(form,'end'),
        versionIds:versions.added,issueIds:issues.added},{releaseVersions:versions.removed,releaseIssues:issues.removed});
    }}>
    <Input name="name" label={t('plans.release')} defaultValue={value?.name} required maxLength={120} data-initial-focus/>
    <div className="plans-form-grid">
      <DateInput name="start" label={t('plans.targetStart')} value={start} onValueChange={setStart} max={end || undefined}/>
      <DateInput name="end" label={t('plans.targetEnd')} value={end} onValueChange={setEnd} min={start || undefined}/>
    </div>
    {!!ids.length && <ul className="plans-settings-rows" aria-label={t('plans.projectVersions')}>
      {ids.map(id => <li key={id}><span>{names[id] ?? t('plans.release')}</span>
        <button type="button" className="icon-btn" onClick={() => setIds(ids.filter(value => value !== id))}
          aria-label={t('plans.removeEntry',{name:names[id] ?? t('plans.release')})}><Icon name="close"/></button></li>)}
    </ul>}
    <div className="plans-form-grid">
      <TargetPicker path="/projects" label={t('plans.project')} value={project} change={next => {setProject(next);setVersion(undefined);}}/>
      {project && <TargetPicker key={project.id} path={'/projects/' + encodeURIComponent(project.id) + '/versions/options'}
        label={t('plans.projectVersions')} value={version} change={setVersion}/>}
    </div>
    <button className="btn plans-secondary" type="button" disabled={!version || ids.includes(version.id)} onClick={() => {
      if (!version) return;
      setIds([...ids,version.id]);
      setNames(old => ({...old,[version.id]:version.name}));
      setVersion(undefined);
    }}><Icon name="plus"/>{t('plans.addVersion')}</button>
    <WorkAssignments ids={issueIds} items={props.items} change={setIssueIds}/>
  </MutationDialog>;
}

function PlanningEditor({edit,model,...props}: EditorProps & {edit:EditRequest}) {
  const [openedModel] = useState(model);
  switch (edit.key) {
    case 'teams': return <TeamEditor value={edit.value} model={openedModel} {...props}/>;
    case 'iterations': return <IterationEditor value={edit.value} model={openedModel} {...props}/>;
    case 'allocations': return <AllocationEditor value={edit.value} model={openedModel} {...props}/>;
    case 'releases': return <ReleaseEditor value={edit.value} model={openedModel} {...props}/>;
  }
}

function Section({kind,edit,titleKey,children,empty,disabled = false}: {
  kind:Collections; edit?:()=>void; titleKey:MessageKey; children?:ReactNode; empty?:MessageKey; disabled?:boolean;
}) {
  const {t} = useText();
  return <section className="plans-panel plans-planning-section">
    <div className="plans-section-head"><h3>{t(titleKey)}</h3>{edit && <button className="btn" type="button" onClick={edit} disabled={disabled}>
      <Icon name="plus"/>{t(addLabels[kind])}</button>}</div>
    {empty && <p className="muted">{t(empty)}</p>}
    {children}
  </section>;
}

function EditResource({kind,name,edit}: {kind:Collections;name:string;edit:()=>void}) {
  const {t} = useText();
  return <button type="button" className="icon-btn" aria-label={t('plans.editResource',{type:t(editLabels[kind]),name})} onClick={edit}><Icon name="settings"/></button>;
}

export function PlanningView({plan,model,items,capacity,view,updated}: {
  plan:Plan; model:PlanPlanning; items:PlanWorkItem[]; capacity?:PlanCapacity; view:'capacity'|'releases'; updated:(model:PlanPlanning) => void;
}) {
  const {t,number,locale,dateOnly} = useText();
  const quantity = (amount:number,unit:PlanTeam['unit'] | PlanAllocation['unit']) => unit === 'percent'
    ? new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:2}).format(amount / 100)
    : t(amountKeys[unit],{count:number(amount)});
  const releaseDates = ({start,end}:PlanRelease) => start && end
    ? t('plans.dateRange',{start:dateOnly(start),end:dateOnly(end)})
    : start ? t('plans.dateFrom',{day:dateOnly(start)})
      : end ? t('plans.dateUntil',{day:dateOnly(end)}) : t('plans.noDates');
  const [edit,setEdit] = useState<EditRequest>();
  const teams = new Map(model.teams.map(team => [team.id,team]));
  const iterations = new Map(model.iterations.map(iteration => [iteration.id,iteration]));
  const people = new Map(model.people?.map(({id,name}) => [id,name]));
  const versions = new Map(model.versions?.map(version => [version.id,version]));
  const measured = new Map(capacity?.iterations.map(iteration => [iteration.id,iteration]));
  const canManage = model.canManage && plan.canManage;
  const create = <K extends Collections,>(key:K) => canManage ? () => setEdit({key} as EditRequest) : undefined;
  return <div className="stack">
    {view === 'capacity' ? <>
      <Section kind="teams" titleKey="plans.teams" edit={create('teams')} empty={model.teams.length ? undefined : 'plans.noTeams'}>
        {!!model.teams.length && <ul className="plans-resource-list">{model.teams.map(team => <li key={team.id}>
          <div><strong>{team.name}</strong><span className="muted">{t(team.teamId ? 'plans.sharedTeam' : 'plans.planTeam')}</span></div>
          <span>{quantity(team.capacity,team.unit)}</span>
          <span className="muted">{t('plans.memberCount',{count:number(team.members)})}</span>
          {!!team.issueIds?.length && <span className="muted">{t('plans.assignmentCount',{count:number(team.issueIds.length)})}</span>}
          {canManage && <EditResource kind="teams" name={team.name} edit={() => setEdit({key:'teams',value:team})}/>}
        </li>)}</ul>}
      </Section>
      <Section kind="iterations" titleKey="plans.iterations" edit={create('iterations')} disabled={!model.teams.length}
        empty={model.iterations.length ? undefined : 'plans.noIterations'}>
        {capacity?.truncated && <p className="plans-warning">{t('plans.capacityTruncated')}</p>}
        {!!model.iterations.length && <ul className="plans-resource-list">{model.iterations.map(iteration => {
          const value = measured.get(iteration.id);
          const team = teams.get(iteration.teamId);
          const dates = t('plans.dateRange',{start:(iteration.start ? dateOnly(iteration.start) : '—'),end:(iteration.end ? dateOnly(iteration.end) : '—')});
          const usage = value && t('plans.capacityUsage',{planned:number(value.planned + value.allocated),capacity:number(value.capacity)});
          return <li key={iteration.id}>
            <div><strong>{iteration.name}</strong><span className="muted">{[team?.name,dates].filter(Boolean).join(' · ')}</span></div>
            {value && <div className="plans-capacity-value">
              <label><span>{usage}</span>
                <meter aria-label={usage} min={0} max={Math.max(1,value.capacity)} value={Math.min(Math.max(1,value.capacity),value.planned + value.allocated)}/></label>
              <span className={value.overloaded ? 'plans-warning' : 'muted'}>{value.overloaded ? t('plans.overload') : t('plans.capacityAvailable')}</span>
              {value.unestimated > 0 && <small>{t('plans.unestimated',{count:number(value.unestimated)})}</small>}
              {iteration.sprintId && value.unassignedIssues > 0 &&
                <small>{t('plans.sprintUnassigned',{count:number(value.unassignedIssues)})}</small>}
            </div>}
            {canManage && <EditResource kind="iterations" name={iteration.name} edit={() => setEdit({key:'iterations',value:iteration})}/>}
          </li>;
        })}</ul>}
      </Section>
      <Section kind="allocations" titleKey="plans.allocations" edit={create('allocations')} disabled={!model.iterations.length}
        empty={model.allocations.length ? undefined : 'plans.noAllocations'}>
        {!!model.allocations.length && <ul className="plans-resource-list">{model.allocations.map(allocation => {
          const iteration = iterations.get(allocation.iterationId);
          const total = measured.get(allocation.iterationId)?.people.find(({personId}) => personId === allocation.personId);
          return <li key={allocation.id}>
            <div><strong>{people.get(allocation.personId) ?? t('plans.person')}</strong>
              <span className="muted">{[iteration?.name,t(`plans.${allocation.kind}`)].filter(Boolean).join(' · ')}</span>
            </div>
            <span>{quantity(allocation.amount,allocation.unit)}</span>
            {total && <span className="muted">{t('plans.capacityUsage',{planned:quantity(total.allocated,'hours'),capacity:quantity(total.available,'hours')})}</span>}
            {canManage && <EditResource kind="allocations" name={t(`plans.${allocation.kind}`)} edit={() => setEdit({key:'allocations',value:allocation})}/>}
          </li>;
        })}</ul>}
      </Section>
    </> : <Section kind="releases" titleKey="plans.releaseCalendar" edit={create('releases')} empty={model.releases.length ? undefined : 'plans.noReleases'}>
      {!!model.releases.length && <ul className="plans-resource-list">{model.releases.map(release => <li key={release.id}>
        <div><strong>{release.name}</strong><span className="muted">{t(release.versionIds.length ? 'plans.crossProjectRelease' : 'plans.planRelease')}</span>
          <ul className="plans-release-versions">{release.versionIds.map(id => {
            const version = versions.get(id);
            return version ? <li key={id}>{t('plans.detailLabel',{name:version.projectKey,detail:version.name})}</li> : null;
          })}</ul>
        </div>
        <span>{releaseDates(release)}</span>
        {!!release.versionIds.length && <span className="muted">{t('plans.versionCount',{count:number(release.versionIds.length)})}</span>}
        {canManage && <EditResource kind="releases" name={release.name} edit={() => setEdit({key:'releases',value:release})}/>}
      </li>)}</ul>}
    </Section>}
    {edit && <PlanningEditor edit={edit} plan={plan} model={model} items={items} updated={updated} close={() => setEdit(undefined)}/>}
  </div>;
}

function ProgramIterationPicker({iteration,items,select}: {
  iteration:PlanIteration; items:PlanWorkItem[]; select:(item:PlanWorkItem,dates:PlanWorkItem['targetDates']) => void;
}) {
  const {t} = useText();
  const [id,setId] = useState('');
  const current = items.find(item => item.id === id);
  return <form className="plans-program-schedule" onSubmit={event => {
    event.preventDefault();
    if (!current) return;
    select(current,{start:iteration.start,end:iteration.end});
    setId('');
  }}>
    <Field label={t('plans.scheduleInIteration')}>
      <select value={id} onChange={({target}) => setId(target.value)}>
        <option value="">{t('plans.choose')}</option>
        {items.map(item => <option key={item.id} value={item.id}>{t('plans.detailLabel',{name:item.key,detail:item.title})}</option>)}
      </select>
    </Field>
    <button className="icon-btn" type="submit" disabled={!current} aria-label={t('plans.scheduleInIteration')}><Icon name="calendar"/></button>
  </form>;
}

export function ProgramBoard({items,model,onEdit,editing}: {
  items:PlanWorkItem[]; model?:PlanPlanning;
  onEdit:(item:PlanWorkItem,dates?:PlanWorkItem['targetDates']) => void; editing:boolean;
}) {
  const {t,dateOnly,number} = useText();
  const groups = new Map<string,{label:string;work:PlanWorkItem[];iteration?:PlanIteration}>();
  const teams = new Map(model?.teams.map(team => [team.id,team]));
  const explicitTeams = new Map(model?.teams.flatMap(team => (team.issueIds ?? []).map(id => [id,team] as const)));
  const directoryTeams = new Map(model?.teams.flatMap(team => team.teamId ? [[team.teamId,team] as const] : []));
  const boardTeams = new Map(model?.teams.flatMap(team => team.boardId ? [[team.boardId,team] as const] : []));
  const teamIterations = new Map<string,PlanIteration[]>();
  const teamChoices = new Map<string,PlanWorkItem[]>();
  for (const iteration of model?.iterations ?? []) {
    const team = teams.get(iteration.teamId);
    if (!team) continue;
    const iterations = teamIterations.get(team.id) ?? [];
    iterations.push(iteration);
    teamIterations.set(team.id,iterations);
    groups.set(iteration.id,{label:t('plans.detailLabel',{name:team.name,detail:iteration.name}),work:[],iteration});
  }
  for (const item of items) {
    const team = explicitTeams.get(item.id) ?? directoryTeams.get(item.teamId ?? '') ?? boardTeams.get(item.sprintBoardId ?? '');
    const iteration = team && teamIterations.get(team.id)?.find(iteration => (
      iteration.sprintId && iteration.sprintId === item.sprintId ||
      item.start && item.start >= iteration.start && item.start <= iteration.end
    ));
    if (team && item.canEdit) {
      const choices = teamChoices.get(team.id) ?? [];
      choices.push(item);
      teamChoices.set(team.id,choices);
    }
    const key = iteration?.id ?? (team?.id ?? item.teamId ?? '') + '/' + (item.sprintId ?? '');
    const group = groups.get(key) ?? {label:t('plans.detailLabel',{
      name:team?.name ?? item.team ?? t('plans.unassigned'),detail:item.sprint ?? t('plans.noIteration'),
    }),work:[]};
    group.work.push(item);
    groups.set(key,group);
  }
  if (!groups.size) return <p className="plans-panel plans-empty-message">{t('plans.programEmpty')}</p>;
  return <div className="plans-scroll plans-program" tabIndex={0} role="region" aria-label={t('plans.program')}>
    {[...groups].map(([key,{work,label,iteration}]) => <section key={key} className="plans-program-column">
      <h3>{label} <span className="muted">{t('plans.programColumnCount',{count:number(work.length)})}</span></h3>
      {iteration && <p className="plans-program-period muted">{t('plans.dateRange',{
        start:(iteration.start ? dateOnly(iteration.start) : '—'),end:(iteration.end ? dateOnly(iteration.end) : '—'),
      })}</p>}
      {iteration && editing && !!teamChoices.get(iteration.teamId)?.length && (
        <ProgramIterationPicker iteration={iteration} items={teamChoices.get(iteration.teamId)!} select={onEdit}/>
      )}
      {!work.length && <p className="plans-program-period muted">{t('plans.emptyIteration')}</p>}
      <ul className="plans-program-items">{work.map(item => <li key={item.id}>
        {item.draftKind === 'create'
          ? <span className="plans-program-identity"><small className="plans-draft-label">{draftLabel(item,t)}</small><strong>{item.title}</strong></span>
          : <Link className="plans-program-identity" to={issuePage(item.key)}>
            <span><code dir="ltr">{item.key}</code>{item.draftKind && <small className="plans-draft-label">{draftLabel(item,t)}</small>}</span>
            <strong>{item.title}</strong>
          </Link>}
        <div><span className="muted">{item.start || item.end
          ? t('plans.dateRange',{start:(item.start ? dateOnly(item.start) : '—'),end:(item.end ? dateOnly(item.end) : '—')}) : t('plans.noDates')}</span>
          {editing && item.canEdit && <button className="icon-btn" type="button" aria-label={t('plans.editDates',{key:item.key})}
            onClick={() => onEdit(item)}><Icon name="calendar"/></button>}</div>
      </li>)}</ul>
    </section>)}
  </div>;
}
