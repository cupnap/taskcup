import {useEffect, useMemo, useRef, useState, type ReactNode, type RefObject} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {
  idSchema, planViewKindSchema,
  type Plan, type PlanCapacity, type PlanDependency, type PlanPlanning, type PlanSavedView, type PlanScenario,
  type PlanSummary, type PlanViewSettings, type PlanWorkItem, type PlanWorkSummary,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource} from '../../ui/hooks';
import {Icon, type IconName} from '../../ui/icon';
import {IssueDialog, More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {SavedViews, ScenarioControls, ScheduleDialog, ShareDialog} from './PlanActions';
import {DateDraftDialog, ReviewDialog} from './PlanDraftDialogs';
import {scenarioParams} from './plan-drafts';
import {PlanDraftCreateDialog} from './PlanDraftCreate';
import {PlanSettings, planUrl} from './PlanSettings';
import {PlanTimeline} from './PlanTimeline';
import {PlanningView, ProgramBoard} from './Planning';
import {DependencyView, SummaryView, WarningList, WorkControls, WorkList, type GroupingField, type WorkSort} from './WorkViews';

const initialSettings: PlanViewSettings = {kind:'timeline',groupBy:'none',colorBy:'none',rollups:true,showCompleted:true};
const viewIcons: Record<PlanViewSettings['kind'],IconName> = {
  timeline:'calendar',list:'list',dependencies:'nodes',program:'board',summary:'chart',capacity:'users',releases:'flag',
};

function Crumbs({name}: {name?:string}) {
  const {t} = useText();
  return <HeaderContextSlot>{name ? <nav className="project-crumbs" aria-label={t('workspace.breadcrumbs')}>
    <Link to="/plans">{t('plans.title')}</Link><Icon name="chevron"/><b className="crumb-project" aria-current="page" title={name}>{name}</b>
  </nav> : <WorkspaceBreadcrumbs section="plans.title"/>}</HeaderContextSlot>;
}

export function PlansDirectory() {
  const {t} = useText();
  const {user} = useSession();
  const navigate = useNavigate();
  const [creating,setCreating] = useState(false);
  const entries = usePages<PlanSummary>(user?.actions?.includes('plans.view') ? '/plans' : null);
  const create = !!user?.actions?.includes('plans.change');
  return <div className="plans-page plans-directory stack">
    <Crumbs/>
    <Title title={t('plans.title')}>{create && <button type="button" className="btn primary" onClick={() => setCreating(true)}>
      <Icon name="plus"/>{t('plans.create')}</button>}</Title>
    <Notice error={entries.error ?? (!user?.actions?.includes('plans.view') ? 'FORBIDDEN' : undefined)}/>
    {user?.actions?.includes('plans.view') && !entries.loaded && !entries.error && <Loading/>}
    {entries.loaded && !entries.items.length && <EmptyState icon="calendar" title={t('plans.empty')} hint={t('plans.emptyHelp')}/>}
    {entries.items.length > 0 && <ul className="plans-directory-list">
      {entries.items.map(item => <li key={item.id}>
        <span className="plans-directory-icon"><Icon name="calendar"/></span>
        <div className="plans-directory-detail">
          <Link to={planUrl(item.id)}>{item.name}</Link>
          {item.description && <span>{item.description}</span>}
        </div>
        <span className="plans-directory-access"><Icon name={item.access === 'private' ? 'lock' : 'users'}/>{t(`plans.${item.access}`)}</span>
      </li>)}
    </ul>}
    {entries.hasMore && <More busy={entries.busy} more={entries.more}/>}
    {creating && <PlanSettings close={() => setCreating(false)} saved={({id}) => {void navigate(planUrl(id));}}/>}
  </div>;
}

type Modal = 'settings' | 'share' | 'review' | 'schedule' | 'warnings';

function PanelState({error,ready,children}: {error?:string;ready:boolean;children:ReactNode}) {
  return <><Notice error={error}/>{ready ? children : !error && <Loading/>}</>;
}

function useActiveViewVisible(viewNav:RefObject<HTMLElement|null>, view:PlanViewSettings['kind']) {
  useEffect(() => {
    const media = window.matchMedia('(max-width: 600px)');
    const keepActiveVisible = () => {
      const nav = viewNav.current;
      const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!nav || !active) return;
      const bounds = nav.getBoundingClientRect();
      const button = active.getBoundingClientRect();
      if (button.left < bounds.left) nav.scrollLeft -= bounds.left - button.left;
      if (button.right > bounds.right) nav.scrollLeft += button.right - bounds.right;
    };
    keepActiveVisible();
    media.addEventListener('change',keepActiveVisible);
    return () => media.removeEventListener('change',keepActiveVisible);
  },[viewNav,view]);
}

function PlanViewNav({view}: {view:PlanViewSettings['kind']}) {
  const {t} = useText();
  const [params] = useSearchParams();
  const viewNav = useRef<HTMLElement>(null);
  useActiveViewVisible(viewNav,view);
  return <nav ref={viewNav} aria-label={t('plans.viewNavigation')} className="plans-view-nav">
    {planViewKindSchema.options.map(kind => {
      const next = new URLSearchParams(params);
      next.delete('savedView');
      next.set('view',kind);
      return <Link key={kind} to={'?' + next} aria-current={view === kind ? 'page' : undefined}>
        <Icon name={viewIcons[kind]}/>{t(`plans.${kind}`)}</Link>;
    })}
  </nav>;
}

function ViewHead({view,creating,warnings,scheduling}: {
  view:PlanViewSettings['kind']; creating?:() => void; warnings:() => void; scheduling?:() => void;
}) {
  const {t} = useText();
  return <div className="plans-section-head">
    <div className="plans-inline plans-section-title">
      <h2 id="plan-view-title">{t(`plans.${view}`)}</h2>
      {creating && <button type="button" className="btn" onClick={creating}><Icon name="plus"/>{t('plans.createWorkDraft')}</button>}
    </div>
    <div className="plans-inline">
      <button type="button" className="btn" onClick={warnings}><Icon name="warning"/>{t('plans.warningCenter')}</button>
      {scheduling && <button type="button" className="btn" onClick={scheduling}><Icon name="bolt"/>{t('plans.autoSchedule')}</button>}
    </div>
  </div>;
}

function WarningsDialog({summary,capacity,planning,rows,close}: {
  summary:{data?:PlanWorkSummary;error?:string}; capacity:{data?:PlanCapacity;error?:string};
  planning?:PlanPlanning; rows:PlanWorkItem[]; close:() => void;
}) {
  const {t} = useText();
  const capacityWarnings = capacity.data?.iterations.filter(iteration => iteration.overloaded).flatMap(iteration => {
    const name = planning?.iterations.find(({id}) => id === iteration.id)?.name;
    return name ? [name] : [];
  }) ?? [];
  return <IssueDialog title={t('plans.warningCenter')} close={close}>
    <PanelState error={summary.error ?? capacity.error} ready={!!summary.data && !!capacity.data}>
      <WarningList summary={summary.data} rows={rows} capacityWarnings={capacityWarnings}/>
    </PanelState>
  </IssueDialog>;
}

function PlanDetail({plan,refresh}: {plan:Plan;refresh:()=>void}) {
  const {t,locale} = useText();
  const navigate = useNavigate();
  const [params,setParams] = useSearchParams();
  const base = planUrl(plan.id);
  const selectedViewId = idSchema.safeParse(params.get('savedView')).data ?? (!params.has('view') ? plan.defaultViewId : null);
  const selectedView = useResource<PlanSavedView>(selectedViewId ? base + '/views/' + encodeURIComponent(selectedViewId) : null);
  const view = selectedView.data?.settings.kind ?? planViewKindSchema.safeParse(params.get('view')).data ?? 'timeline';
  const scenarioId = idSchema.safeParse(params.get('scenario')).data ?? plan.defaultScenarioId;
  const [scope,setScope] = useState<PlanViewSettings>(initialSettings);
  const [override,setOverride] = useState<{id:string;settings:PlanViewSettings}>();
  const [sort,setSort] = useState<WorkSort>();
  const settings = useMemo(() => ({
    ...(override && override.id === selectedViewId ? override.settings : selectedView.data?.settings ?? scope),kind:view,
  }),[scope,view,selectedView.data,selectedViewId,override]);
  const [term,setTerm] = useState('');
  const [modal,setModal] = useState<Modal>();
  const [edited,setEdited] = useState<{item:PlanWorkItem; proposed?:PlanWorkItem['targetDates']}>();
  const [creation,setCreation] = useState<{parent?:PlanWorkItem}>();
  const [revision,setRevision] = useState(0);
  const [viewsVersion,setViewsVersion] = useState(0);
  const [scenarioChange,setScenarioChange] = useState<PlanScenario>();
  const [localPlanning,setPlanning] = useState<PlanPlanning>();
  const scenarioList = usePages<PlanScenario>(base + '/scenarios',revision);
  const currentScenario = useResource<PlanScenario>(base + '/scenarios/' + encodeURIComponent(scenarioId));
  const scenario = [scenarioChange,currentScenario.data,...scenarioList.items].filter(
    (item): item is PlanScenario => !!item && item.id === scenarioId,
  ).reduce<PlanScenario | undefined>((current,item) => !current || item.version > current.version ? item : current,undefined);
  const savedViews = usePages<PlanSavedView>(base + '/views',viewsVersion);
  const workView = view === 'timeline' || view === 'list';
  const timeline = view === 'timeline';
  const grouping = useResource<{fields:GroupingField[]}>(workView ? base + '/grouping-fields' : null);
  const paramsForScope = new URLSearchParams({scenarioId,showCompleted:String(settings.showCompleted),
    ...(workView && settings.groupBy !== 'none' && {groupBy:settings.groupBy}),
    ...(workView && settings.colorBy !== 'none' && {colorBy:settings.colorBy}),
    ...(sort && {sort:sort.key,direction:sort.direction})});
  const itemsPath = base + '/items?' + paramsForScope;
  const work = usePages<PlanWorkItem>(itemsPath,revision);
  const dependencies = usePages<PlanDependency>(timeline || view === 'dependencies' || modal === 'share'
    ? base + '/dependencies' + scenarioParams(scenarioId) : null,revision);
  const needSummary = view === 'summary' || modal === 'warnings';
  const summary = useResource<PlanWorkSummary>(needSummary ? base + '/summary' + scenarioParams(scenarioId) : null);
  const needCapacity = view === 'capacity' || modal === 'warnings';
  const capacity = useResource<PlanCapacity>(needCapacity ? base + '/capacity' + scenarioParams(scenarioId) : null);
  const needPlanning = timeline || view === 'program' || view === 'capacity' || view === 'releases' || modal === 'warnings' || modal === 'share';
  const resources = useResource<PlanPlanning>(needPlanning ? base + '/planning' : null);
  const planning = localPlanning && (!resources.data || localPlanning.version > resources.data.version) ? localPlanning : resources.data;
  const filter = term.trim().toLocaleLowerCase(locale);
  const items = useMemo(() => filter ? work.items.filter(item =>
    (item.key + ' ' + item.title).toLocaleLowerCase(locale).includes(filter),
  ) : work.items,[filter,locale,work.items]);
  const canDraft = plan.canEdit && !!scenario;
  const edit = (item:PlanWorkItem, proposed?:PlanWorkItem['targetDates']) => setEdited({item,proposed});
  const close = () => setModal(undefined);
  function touched(result?:PlanScenario) {
    if (result) setScenarioChange(result);
    setRevision(value => value + 1);
    currentScenario.refresh();
    summary.refresh();
    capacity.refresh();
  }
  function updateSettings(next:PlanViewSettings) {
    if (selectedViewId) {
      setOverride({id:selectedViewId,settings:next});
      return;
    }
    setScope(next);
    if (next.kind !== view) setParams(previous => {
      previous.delete('savedView');
      previous.set('view',next.kind);
      return previous;
    });
  }
  function selectSavedView(id:string) {
    setOverride(undefined);
    setParams(previous => {
      if (id) previous.set('savedView',id);
      else previous.delete('savedView');
      previous.set('view',view);
      return previous;
    });
  }
  return <div className="plans-page plans-detail stack">
    <Crumbs name={plan.name}/>
    <Title title={plan.name}>
      <div className="plans-primary-actions">
        {plan.canManage && <button type="button" className="btn" onClick={() => setModal('settings')}><Icon name="settings"/>{t('plans.settings')}</button>}
        <button type="button" className="btn" onClick={() => setModal('share')}><Icon name="link"/>{t('plans.share')}</button>
        {canDraft && <button type="button" className="btn primary" onClick={() => setModal('review')}><Icon name="audit"/>{t('plans.review')}</button>}
      </div>
    </Title>
    {plan.description && <p className="plans-description muted">{plan.description}</p>}
    <PlanViewNav view={view}/>
    <div className="plans-toolbar">
      <ScenarioControls plan={plan} scenarioId={scenarioId} scenario={scenario} pages={scenarioList} changed={touched}
        selected={id => setParams(previous => {previous.set('scenario',id);return previous;})}/>
      <SavedViews plan={plan} settings={settings} views={savedViews} view={selectedView.data}
        refresh={() => {setOverride(undefined);setViewsVersion(value => value + 1);selectedView.refresh();}}
        refreshPlan={refresh} selected={selectedViewId ?? ''} setSelected={selectSavedView}/>
    </div>
    <Notice error={scenarioList.error ?? currentScenario.error ?? savedViews.error ?? selectedView.error}/>
    <section className="plans-view stack" aria-labelledby="plan-view-title">
      <ViewHead view={view} creating={workView && canDraft ? () => setCreation({}) : undefined} warnings={() => setModal('warnings')}
        scheduling={canDraft ? () => setModal('schedule') : undefined}/>
      {workView && <>
        <WorkControls value={settings} term={term} setTerm={setTerm} change={updateSettings} fields={grouping.data?.fields ?? []}/>
        <Notice error={grouping.error ?? (timeline ? dependencies.error ?? resources.error : undefined)}/>
        <PanelState error={work.error} ready={work.loaded}>
          {!timeline && <WorkList items={items} settings={settings} editing={canDraft} onEdit={edit} sort={sort}
              onSort={key => setSort({key,direction:sort?.key === key && sort.direction === 'asc' ? 'desc' : 'asc'})}/>}
        </PanelState>
        {timeline && <PlanTimeline items={items} settings={settings} editing={canDraft} onEdit={edit} ready={work.loaded}
          links={dependencies.items} releases={planning?.releases ?? []}
          onCreateChild={canDraft ? parent => setCreation({parent}) : undefined}/>}
        {timeline && items.length > 0 && dependencies.hasMore && <button type="button" className="btn plans-more-links"
          disabled={dependencies.busy} onClick={dependencies.more}>{t('plans.moreDependencies')}</button>}
      </>}
      {view === 'dependencies' && <PanelState error={dependencies.error} ready={dependencies.loaded}>
        <DependencyView rows={dependencies.items}/>
        {dependencies.hasMore && <More busy={dependencies.busy} more={dependencies.more}/>}
      </PanelState>}
      {view === 'program' && <PanelState error={work.error ?? resources.error} ready={work.loaded}>
        <ProgramBoard items={work.items} model={planning} editing={canDraft} onEdit={edit}/>
      </PanelState>}
      {view === 'summary' && <PanelState error={summary.error} ready={!!summary.data}>
        {summary.data && <SummaryView summary={summary.data}/>}
      </PanelState>}
      {(view === 'capacity' || view === 'releases') && <PanelState error={resources.error ?? capacity.error} ready={!!planning}>
        {planning && <PlanningView plan={plan} model={planning} items={work.items} capacity={capacity.data} view={view} updated={state => {
          setPlanning(state);resources.refresh();capacity.refresh();
        }}/>}
      </PanelState>}
      {(workView || view === 'program') && work.hasMore && <More busy={work.busy} more={work.more}/>}
    </section>
    {modal === 'settings' && <PlanSettings plan={plan} close={close} saved={() => {refresh();grouping.refresh();resources.refresh();touched();}}
      deleted={() => {void navigate('/plans');}}/>}
    {modal === 'share' && <ShareDialog plan={plan} scenarioId={scenarioId} settings={settings} items={items}
      itemsPath={itemsPath} loadedCount={work.items.length} links={dependencies.items} releases={planning?.releases ?? []} close={close}/>}
    {modal === 'review' && scenario && <ReviewDialog plan={plan} scenario={scenario} close={close} updated={version => touched({...scenario,version})}/>}
    {modal === 'schedule' && scenario && <ScheduleDialog plan={plan} scenario={scenario} close={close} updated={touched}/>}
    {modal === 'warnings' && <WarningsDialog summary={summary} capacity={capacity} planning={planning} rows={work.items} close={close}/>}
    {edited && scenario && <DateDraftDialog plan={plan} scenario={scenario} {...edited} close={() => setEdited(undefined)} updated={touched}/>}
    {creation && scenario && <PlanDraftCreateDialog plan={plan} scenario={scenario} parent={creation.parent}
      close={() => setCreation(undefined)} updated={version => touched({...scenario,version})}/>}
  </div>;
}

export function PlanPage() {
  const {t} = useText();
  const {planId = ''} = useParams();
  const valid = idSchema.safeParse(planId).success;
  const plan = useResource<Plan>(valid ? planUrl(planId) : null);
  if (plan.data) return <PlanDetail key={plan.data.id} plan={plan.data} refresh={plan.refresh}/>;
  return <div className="plans-page stack">
    <Crumbs/><Title title={t('plans.title')}/>
    <Notice error={valid ? plan.error : 'NOT_FOUND'}/>
    {valid && !plan.error && <Loading/>}
  </div>;
}
