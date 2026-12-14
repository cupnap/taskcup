import {useState, type FormEvent} from 'react';
import {
  planCreateSchema, planSourceKey, planUpdateSchema, type IssueOptions, type IssueSearchResult, type Plan,
  type PlanCreate, type PlanSource,
} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText} from '../issues/api';
import {IssueDialog, IssuePicker} from '../issues/common';
import {TargetPicker, type NamedTarget} from '../query/FilterSharing';

export const planUrl = (id: string) => '/plans/' + encodeURIComponent(id);
type Share = PlanCreate['shares'][number];
type Exclusions = PlanCreate['exclusions'];
const sourcePaths = {project:'/projects', board:'/boards',filter:'/query/filters'} as const;
const sharePaths = {user:'/query/filter-people',group:'/query/groups'} as const;
const emptyExclusions: Exclusions = {completedBeforeDays:null,issueIds:[],statusIds:[],typeIds:[]};

export function ActionRow({close, busy, action, disabled = false, danger = false}: {
  close: () => void; busy: boolean; action: string; disabled?: boolean; danger?: boolean;
}) {
  const {t} = useText();
  return <div className="issue-actions">
    <button type="button" className="btn" onClick={close} disabled={busy}>{t('plans.cancel')}</button>
    <button className={danger ? 'btn danger' : 'btn primary'} disabled={busy || disabled}>{action}</button>
  </div>;
}

function NamedSource({source, name}: {source: PlanSource; name?: string}) {
  const {t} = useText();
  const row = useResource<NamedTarget>(name ? null : sourcePaths[source.kind] + '/' + encodeURIComponent(source.id));
  return <><span className="plans-item-kind">{t(`plans.${source.kind}`)}</span>
    <span>{name || row.data?.name || t(row.error ? 'plans.missingSource' : 'workspace.loading')}</span></>;
}

function SourceFields({sources, change, names, onNamed, locked}: {
  sources: PlanSource[]; change: (sources: PlanSource[]) => void; names: Record<string,string>;
  onNamed: (key: string, name: string) => void; locked?:boolean;
}) {
  const {t} = useText();
  const [kind, setKind] = useState<PlanSource['kind']>('project');
  const [selection, setSelection] = useState<NamedTarget>();
  const duplicate = sources.some(source => source.kind === kind && source.id === selection?.id);
  return <fieldset className="plans-fieldset">
    <legend>{t('plans.sources')}</legend>
    <p className="muted">{t(locked ? 'plans.sourcesIncomplete' : 'plans.sourceHelp')}</p>
    {!!sources.length && <ul className="plans-settings-rows">
      {sources.map(source => {
        const key = source.kind + '/' + source.id;
        return <li key={key}><NamedSource source={source} name={names[key]} />
          {!locked && <button type="button" className="icon-btn" onClick={() => change(sources.filter(item => item !== source))}
            aria-label={t('plans.removeEntry', {name:names[key] || t(`plans.${source.kind}`)})}><Icon name="close"/></button>}
        </li>;
      })}
    </ul>}
    {!locked && <><div className="plans-form-grid">
      <Field label={t('plans.sourceKind')}>
        <select value={kind} onChange={({target}) => {
          setKind(target.value as PlanSource['kind']); setSelection(undefined);
        }}>
          {Object.keys(sourcePaths).map(key => <option value={key} key={key}>{t(`plans.${key as PlanSource['kind']}`)}</option>)}
        </select>
      </Field>
      <TargetPicker key={kind} path={sourcePaths[kind]} label={t('plans.source')} value={selection} change={setSelection}/>
    </div>
    <button type="button" className="btn plans-secondary" onClick={() => {
      if (!selection || duplicate) return;
      onNamed(kind + '/' + selection.id, selection.name);
      change([...sources,{kind,id:selection.id}]);
      setSelection(undefined);
    }} disabled={!selection || duplicate || sources.length >= 50}><Icon name="plus"/>{t('plans.addSource')}</button></>}
  </fieldset>;
}

function ShareName({share, name}: {share: Share; name?: string}) {
  const {t} = useText();
  const path = share.kind === 'user' ? sharePaths.user + '?' + new URLSearchParams({id:share.id}) : sharePaths.group + '?limit=100';
  const result = useResource<{items: NamedTarget[]}>(name ? null : path);
  return <>{name || result.data?.items.find(({id}) => id === share.id)?.name || t('plans.unavailable')}</>;
}

function ShareFields({access, changeAccess, shares, changeShares}: {
  access: PlanCreate['access']; changeAccess: (access: PlanCreate['access']) => void;
  shares: PlanCreate['shares']; changeShares: (shares: PlanCreate['shares']) => void;
}) {
  const {t} = useText();
  const [kind, setKind] = useState<Share['kind']>('user');
  const [role, setRole] = useState<Share['role']>('viewer');
  const [person, setPerson] = useState<NamedTarget>();
  const [names,setNames] = useState<Record<string,string>>({});
  const duplicate = shares.some(share => share.kind === kind && share.id === person?.id);
  return <fieldset className="plans-fieldset">
    <legend className="sr-only">{t('plans.sharingSettings')}</legend>
    <Field label={t('plans.sharingAudience')} hint="plans.sharingHelp">
      <select value={access} onChange={({target}) => changeAccess(target.value as PlanCreate['access'])}>
        <option value="private">{t('plans.private')}</option>
        <option value="authenticated">{t('plans.authenticated')}</option>
      </select>
    </Field>
    {!!shares.length && <ul className="plans-settings-rows">
      {shares.map(share => {
        const key = share.kind + '/' + share.id;
        return <li key={key}><span className="plans-item-kind">{t(`plans.${share.kind}`)}</span>
          <span><ShareName share={share} name={names[key]}/></span><span className="muted">{t(`plans.${share.role}`)}</span>
          <button type="button" className="icon-btn" onClick={() => changeShares(shares.filter(item => item !== share))}
            aria-label={t('plans.removeEntry',{name:names[key] || t(`plans.${share.kind}`)})}><Icon name="close"/></button>
        </li>;
      })}
    </ul>}
    <div className="plans-form-grid">
      <Field label={t('plans.shareTarget')}><select value={kind} onChange={({target}) => {
        setKind(target.value as Share['kind']); setPerson(undefined);
      }}><option value="user">{t('plans.user')}</option><option value="group">{t('plans.group')}</option></select></Field>
      <TargetPicker key={kind} path={sharePaths[kind]} label={t(`plans.${kind}`)} value={person} change={setPerson} searchable/>
      <Field label={t('plans.shareRole')}><select value={role} onChange={({target}) => setRole(target.value as Share['role'])}>
        <option value="viewer">{t('plans.viewer')}</option><option value="editor">{t('plans.editor')}</option>
      </select></Field>
    </div>
    <button type="button" className="btn plans-secondary" disabled={!person || duplicate || shares.length >= 100} onClick={() => {
      if (!person || duplicate) return;
      setNames(old => ({...old,[kind + '/' + person.id]:person.name}));
      changeShares([...shares,{kind,id:person.id,role}]);
      setPerson(undefined);
    }}><Icon name="plus"/>{t('plans.addShare')}</button>
  </fieldset>;
}

function ExclusionOptions({projectId, value, change}: {
  projectId: string; value: Exclusions; change: (exclusions: Exclusions) => void;
}) {
  const {t} = useText();
  const {data,error} = useResource<IssueOptions>(sourcePaths.project + '/' + encodeURIComponent(projectId) + '/issue-options');
  const distinct = (items: NamedTarget[]) => [...new Map(items.map(item => [item.id,item])).values()];
  const options = {
    typeIds: distinct(data?.types.map(type => ({id:type.catalogueId ?? type.id, name:type.name})) ?? []), statusIds:data?.statuses ?? [],
  };
  return <>
    <Notice error={error}/>
    <div className="plans-form-grid">
      {(['typeIds','statusIds'] as const).map((key,i) => <Field key={key} label={t(i === 0 ? 'plans.excludeTypes' : 'plans.excludeStatuses')}>
        <select multiple size={4} value={value[key]} onChange={({target}) => {
          const shown = new Set(options[key].map(({id}) => id));
          change({...value,[key]:[...value[key].filter(id => !shown.has(id)), ...Array.from(target.selectedOptions, option => option.value)]});
        }}>{options[key].map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
      </Field>)}
    </div>
  </>;
}

function ExclusionFields({sources, value, change}: {
  sources: PlanSource[]; value: Exclusions; change: (exclusions: Exclusions) => void;
}) {
  const {t} = useText();
  const [issue,setIssue] = useState<IssueSearchResult | null>(null);
  const [issues,setIssues] = useState<Record<string,string>>({});
  const [selected,setSelected] = useState<NamedTarget>();
  const first = sources.find(source => source.kind === 'project');
  const fallback = useResource<NamedTarget>(first ? '/projects/' + encodeURIComponent(first.id) : null);
  const current = selected ?? fallback.data;
  return <fieldset className="plans-fieldset">
    <legend>{t('plans.exclusions')}</legend>
    <p className="muted">{t('plans.exclusionsHelp')}</p>
    <Input label={t('plans.completedBefore')} type="number" inputMode="numeric" min={0} max={3650}
      value={value.completedBeforeDays ?? ''} onChange={({target}) => change({...value,completedBeforeDays:target.value === '' ? null : Number(target.value)})}/>
    <TargetPicker path="/projects" label={t('plans.exclusionSourceProject')} value={current} change={setSelected}/>
    {current && <ExclusionOptions projectId={current.id} value={value} change={change}/>}
    <IssuePicker label={t('plans.excludeIssue')} value={issue} onChange={setIssue}/>
    <button type="button" className="btn plans-secondary" disabled={!issue || value.issueIds.includes(issue.id)} onClick={() => {
      if (!issue) return;
      setIssues(old => ({...old,[issue.id]:issue.key}));
      change({...value, issueIds:[...value.issueIds,issue.id]});
      setIssue(null);
    }}><Icon name="plus"/>{t('plans.excludeAdd')}</button>
    {!!value.issueIds.length && <ul className="plans-settings-rows" aria-label={t('plans.excludeIssues')}>
      {value.issueIds.map(id => <li key={id}><span>{issues[id] ?? t('plans.workItem')}</span>
        <button type="button" className="icon-btn" onClick={() => change({...value,issueIds:value.issueIds.filter(item => item !== id)})}
          aria-label={t('plans.removeEntry',{name:issues[id] ?? t('plans.workItem')})}><Icon name="close"/></button></li>)}
    </ul>}
  </fieldset>;
}

export function PlanSettings({plan: initialPlan, close, saved, deleted}: {
  plan?: Plan; close: () => void; saved: (plan: Plan) => void; deleted?: () => void;
}) {
  const {t} = useText();
  const [plan] = useState(initialPlan);
  const [sources,setSources] = useState<PlanSource[]>(plan?.sources ?? []);
  const [names,setNames] = useState<Record<string,string>>({});
  const [shares,setShares] = useState<PlanCreate['shares']>(plan?.shares ?? []);
  const [access,setAccess] = useState<PlanCreate['access']>(plan?.access ?? 'private');
  const [exclusions,setExclusions] = useState<Exclusions>(plan?.exclusions ?? emptyExclusions);
  const [deleting,setDeleting] = useState(false);
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  const sourcesChanged = !plan || JSON.stringify(sources) !== JSON.stringify(plan.sources);
  const sharesChanged = !plan || JSON.stringify(shares) !== JSON.stringify(plan.shares);
  const exclusionsChanged = !plan || JSON.stringify(exclusions) !== JSON.stringify(plan.exclusions);
  const emptySourceSet = sourcesChanged && !sources.length;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (emptySourceSet || task.busy) return;
    const form = new FormData(event.currentTarget);
    const retained = new Set(sources.map(planSourceKey));
    const removedSources = sourcesChanged ? plan?.sources.filter(source => !retained.has(planSourceKey(source))) : undefined;
    const input = {
      name:issueFormText(form,'name'),description:issueFormText(form,'description'),access,
      ...(sourcesChanged && {sources}), ...(sharesChanged && {shares}), ...(exclusionsChanged && {exclusions}),
    };
    void task.run(async () => {
      saved(plan ? await send<Plan>(planUrl(plan.id), 'PATCH', planUpdateSchema,{
        ...input,version:plan.version,...(removedSources?.length && {removedSources}),
      })
        : await send<Plan>('/plans','POST',planCreateSchema,input));
      close();
    });
  }

  if (plan && deleting) return <IssueDialog key="delete" title={t('plans.delete')} close={() => {if (!task.busy) setDeleting(false);}}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        await command(planUrl(plan.id) + '?' + new URLSearchParams({version:String(plan.version)}), 'DELETE');
        deleted?.();
        close();
      });
    }}>
      <p>{t('plans.deleteHelp')}</p><Notice error={task.error}/>
      <ActionRow close={() => setDeleting(false)} busy={task.busy} action={t('plans.delete')} danger/>
    </form>
  </IssueDialog>;

  return <IssueDialog key="settings" title={t(plan ? 'plans.settings' : 'plans.create')} close={dismiss}>
    <form className="stack plans-settings-form" onSubmit={submit}>
      <Input label={t('plans.name')} name="name" required maxLength={120} defaultValue={plan?.name} data-initial-focus/>
      <Field label={t('plans.description')}><textarea name="description" maxLength={4000} rows={2} defaultValue={plan?.description}/></Field>
      <SourceFields sources={sources} names={names} locked={plan?.sourcesIncomplete}
        onNamed={(key,name) => setNames(old => ({...old,[key]:name}))} change={setSources}/>
      <details className="plans-settings-details" open={plan ? true : undefined}>
        <summary>{t('plans.audience')}</summary>
        <ShareFields access={access} changeAccess={setAccess} shares={shares} changeShares={setShares}/>
      </details>
      <details className="plans-settings-details">
        <summary>{t('plans.exclusions')}</summary>
        <ExclusionFields sources={sources} value={exclusions} change={setExclusions}/>
      </details>
      <Notice error={task.error}/>
      <div className="plans-settings-actions">
        {plan && <button className="btn danger" type="button" onClick={() => {task.clear();setDeleting(true);}} disabled={task.busy}>{t('plans.delete')}</button>}
        <ActionRow close={dismiss} busy={task.busy} action={t(plan ? 'plans.save' : 'plans.create')} disabled={emptySourceSet}/>
      </div>
    </form>
  </IssueDialog>;
}
