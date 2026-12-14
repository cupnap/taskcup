import {useRef, useState, type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import {
  planSavedViewCreateSchema, planSavedViewDefaultInputSchema, planSavedViewUpdateSchema, planScenarioColorSchema,
  planScenarioCreateSchema, planScenarioUpdateSchema, planScheduleRequestSchema, type Plan, type PlanScenario,
  type PlanSavedView, type PlanDependency, type PlanRelease, type PlanScheduleResult, type PlanViewSettings, type PlanWorkItem,
} from '@taskcup/shared';
import {command, get, page, RequestError, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {zonedDateTime} from '../../ui/DateTimeInput';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText, issuePage} from '../issues/api';
import {IssueDialog, More} from '../issues/common';
import {ActionRow, planUrl} from './PlanSettings';
import {exportTimeline} from './PlanTimeline';
import {scenarioParams, scenarioPath, stage} from './plan-drafts';

const scheduleReasons: Record<PlanScheduleResult['unscheduled'][number]['reason'], MessageKey> = {
  cycle:'plans.scheduleCycle', capacity:'plans.scheduleCapacity', dependency:'plans.scheduleDependency',
  dependencyDates:'plans.scheduleDependencyDates', dueDate:'plans.scheduleDueDate', noEstimate:'plans.scheduleEstimate',
};

type NameDialogProps = {titleKey: MessageKey; action: MessageKey; name?: string; copying?: boolean;
  scenarioColor?: boolean; color?: PlanScenario['color']; close: () => void;
  save:(name:string,copying:boolean,color?:PlanScenario['color']) => Promise<void>};
function NameDialog({titleKey,action,name,copying,scenarioColor,color,close,save}: NameDialogProps) {
  const {t} = useText();
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void task.run(async () => {
      const value = issueFormText(form,'color');
      await save(issueFormText(form,'name'),form.has('copy'),value === 'none' ? null : planScenarioColorSchema.safeParse(value).data);
      close();
    });
  }
  return <IssueDialog title={t(titleKey)} close={dismiss}>
    <form className="stack" onSubmit={submit}>
      <Input label={t('plans.shortName')} name="name" defaultValue={name} maxLength={120} required data-initial-focus/>
      {copying && <label className="plans-check"><input type="checkbox" name="copy"/>{t('plans.copyScenario')}</label>}
      {scenarioColor && <Field label={t('plans.scenarioColor')}><select name="color" defaultValue={color ?? (copying ? '' : 'none')}>
        {copying && <option value="">{t('plans.scenarioColorAutomatic')}</option>}
        <option value="none">{t('plans.none')}</option>
        {planScenarioColorSchema.options.map(key => <option value={key} key={key}>{t(`plans.color.${key}`)}</option>)}
      </select></Field>}
      <Notice error={task.error}/>
      <ActionRow close={dismiss} busy={task.busy} action={t(action)}/>
    </form>
  </IssueDialog>;
}

function RemoveDialog({titleKey,description,close,remove}: {titleKey:MessageKey; description?:MessageKey; close:() => void; remove:() => Promise<void>}) {
  const {t} = useText();
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  return <IssueDialog title={t(titleKey)} close={dismiss}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {await remove();close();});
    }}>
      {description && <p>{t(description)}</p>}
      <Notice error={task.error}/>
      <ActionRow close={dismiss} busy={task.busy} action={t(titleKey)} danger/>
    </form>
  </IssueDialog>;
}

export function ScenarioControls({plan,scenarioId,scenario,pages,selected,changed}: {
  plan:Plan; scenarioId:string; scenario?:PlanScenario; pages:ReturnType<typeof usePages<PlanScenario>>;
  selected:(id:string) => void; changed:(scenario?:PlanScenario) => void;
}) {
  const {t} = useText();
  const [modal,setModal] = useState<'new' | 'rename' | 'remove'>();
  const close = () => setModal(undefined);
  const base = planUrl(plan.id) + '/scenarios';
  const scenarioOptions = scenario && !pages.items.some(({id}) => id === scenario.id) ? [...pages.items,scenario] : pages.items;
  const editable = plan.canEdit && !!scenario && !scenario.isDefault;
  return <div className="plans-inline">
    <Field label={t('plans.scenario')}><select value={scenarioId}
      title={scenario?.isDefault ? t('plans.baseScenario') : scenario?.name} onChange={({target}) => selected(target.value)}>
      {!scenarioOptions.some(({id}) => id === plan.defaultScenarioId) && <option value={plan.defaultScenarioId}>{t('plans.baseScenario')}</option>}
      {scenarioOptions.map(item => <option value={item.id} key={item.id}>{item.isDefault ? t('plans.baseScenario') : item.name}</option>)}
    </select></Field>
    {scenario?.color && <span className="plans-scenario-color" data-color={scenario.color}
      title={t(`plans.color.${scenario.color}`)} aria-label={t(`plans.color.${scenario.color}`)} role="img"/>}
    {pages.hasMore && <More busy={pages.busy} more={pages.more}/>}
    {plan.canEdit && <button className="btn plans-toolbar-action" type="button" onClick={() => setModal('new')}
      title={t('plans.newScenario')}><Icon name="plus"/><span>{t('plans.newScenario')}</span></button>}
    {editable && <>
      <button className="icon-btn" type="button" title={t('plans.renameScenario')} aria-label={t('plans.renameScenario')} onClick={() => setModal('rename')}><Icon name="settings"/></button>
      <button className="icon-btn" type="button" title={t('plans.deleteScenario')} aria-label={t('plans.deleteScenario')} onClick={() => setModal('remove')}><Icon name="archive"/></button>
    </>}
    {modal === 'new' && <NameDialog titleKey="plans.newScenario" action="plans.createAction" copying={!!scenario} scenarioColor close={close}
      save={async (name,copying,color) => {
        const created = await send<PlanScenario>(base,'POST',planScenarioCreateSchema,
          {name,color,copyFrom:copying ? scenarioId : undefined});
        changed(created);
        selected(created.id);
      }}/>}
    {modal === 'rename' && scenario && <NameDialog titleKey="plans.renameScenario" action="plans.save" close={close} name={scenario.name}
      scenarioColor color={scenario.color}
      save={async (name,_copying,color) => changed(await send<PlanScenario>(scenarioPath(plan.id,scenarioId),'PATCH',
        planScenarioUpdateSchema,{name,color,version:scenario.version}))}/>}
    {modal === 'remove' && scenario && <RemoveDialog titleKey="plans.deleteScenario" description="plans.deleteScenarioHelp" close={close}
      remove={async () => {
        await command(scenarioPath(plan.id,scenarioId) + '?' + new URLSearchParams({version:String(scenario.version)}),'DELETE');
        selected(plan.defaultScenarioId);
        changed();
      }}/>}
  </div>;
}

export function SavedViews({plan,settings,views,view,refresh,refreshPlan,selected,setSelected}: {
  plan:Plan; settings:PlanViewSettings; views:ReturnType<typeof usePages<PlanSavedView>>;
  view?:PlanSavedView; refresh:() => void; refreshPlan:()=>void; selected:string; setSelected:(id:string) => void;
}) {
  const {t} = useText();
  const [modal,setModal] = useState<'new' | 'update' | 'remove'>();
  const close = () => setModal(undefined);
  const task = useTask();
  const viewOptions = view && !views.items.some(item => item.id === view.id) ? [...views.items,view] : views.items;
  const isDefault = !!view && plan.defaultViewId === view.id;
  const base = planUrl(plan.id) + '/views';
  const path = view && base + '/' + encodeURIComponent(view.id);
  return <div className="plans-inline">
    <Field label={t('plans.savedViews')}><select value={selected} onChange={({target}) => setSelected(target.value)}>
      <option value="">{t('plans.unsavedView')}</option>
      {viewOptions.map(item => <option value={item.id} key={item.id}>{item.id === plan.defaultViewId
        ? t('plans.defaultViewName',{name:item.name}) : item.name}</option>)}
    </select></Field>
    {views.hasMore && <More busy={views.busy} more={views.more}/>}
    {plan.canEdit && <button className="btn plans-toolbar-action" type="button" onClick={() => setModal('new')}
      title={t('plans.saveView')}><Icon name="bookmark"/><span>{t('plans.saveView')}</span></button>}
    {plan.canEdit && view && <>
      <button className="icon-btn" type="button" title={t('plans.updateView')} aria-label={t('plans.updateView')} onClick={() => setModal('update')}><Icon name="settings"/></button>
      <button className="icon-btn" type="button" title={t('plans.deleteView')} aria-label={t('plans.deleteView')} onClick={() => setModal('remove')}><Icon name="archive"/></button>
    </>}
    {plan.canManage && view && <button className="icon-btn" type="button" disabled={task.busy}
      title={t(isDefault ? 'plans.clearDefaultView' : 'plans.useDefaultView')}
      aria-label={t(isDefault ? 'plans.clearDefaultView' : 'plans.useDefaultView')}
      aria-pressed={isDefault} onClick={() => {void task.run(async () => {
        await send(base + '/default','PUT',planSavedViewDefaultInputSchema,{version:plan.version,viewId:isDefault ? null : view.id});
        refreshPlan();
      });}}><Icon name="flag"/></button>}
    <Notice error={task.error}/>
    {modal === 'new' && <NameDialog titleKey="plans.saveView" action="plans.save" close={close} save={async name => {
      const created = await send<PlanSavedView>(base,'POST',planSavedViewCreateSchema,{name,settings});
      setSelected(created.id); refresh();
    }}/>}
    {modal === 'update' && view && path && <NameDialog titleKey="plans.updateView" action="plans.save" close={close} name={view.name}
      save={async name => {await send(path,'PATCH',planSavedViewUpdateSchema,{name,settings,version:view.version});refresh();}}/>}
    {modal === 'remove' && view && path && <RemoveDialog titleKey="plans.deleteView" close={close} remove={async () => {
      await command(path + '?' + new URLSearchParams({version:String(view.version)}),'DELETE');
      setSelected(''); refresh(); refreshPlan();
    }}/>}
  </div>;
}

export function ScheduleDialog({plan,scenario,close,updated}: {
  plan:Plan; scenario:PlanScenario; close:() => void; updated:(result:PlanScenario) => void;
}) {
  const {t,dateOnly} = useText();
  const {user} = useSession();
  const [today] = useState(() => zonedDateTime(new Date().toISOString(),user?.timeZone ?? 'UTC').day);
  const [preview,setPreview] = useState<PlanScheduleResult>();
  const [selected,setSelected] = useState(new Set<string>());
  const task = useTask();
  const dismiss = () => {if (!task.busy) close();};
  const changes = (preview?.changes ?? []).filter(({issueId}) => selected.has(issueId))
    .map(({issueId,revision,patch}) => ({issueId,revision,patch:{targetDates:patch}}));
  return <IssueDialog title={t('plans.autoSchedule')} close={dismiss}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const form = new FormData(event.currentTarget);
      void task.run(async () => {
        const result = await send<PlanScheduleResult>(planUrl(plan.id) + '/auto-schedule','POST',planScheduleRequestSchema,{
          start:issueFormText(form,'start'),overwrite:form.has('overwrite'),scenarioId:scenario.id,
        });
        setSelected(new Set(result.changes.length <= 50 ? result.changes.map(({issueId}) => issueId) : []));
        setPreview(result);
      });
    }}>
      <p className="muted">{t('plans.scheduleHelp')}</p>
      <DateInput name="start" label={t('plans.targetStart')} required defaultValue={today} onValueChange={() => setPreview(undefined)}/>
      <label className="plans-check"><input type="checkbox" name="overwrite" onChange={() => setPreview(undefined)}/>{t('plans.overwrite')}</label>
      {preview && <>
        {!preview.changes.length && <p>{t('plans.scheduleEmpty')}</p>}
        {preview.changes.length > 50 && <p className="muted">{t('plans.scheduleSelect')}</p>}
        {!!preview.changes.length && <ul className="plans-settings-rows">{preview.changes.map(({issueId,key,patch}) => <li key={issueId}>
          <label className="plans-check plans-schedule-key"><input type="checkbox" checked={selected.has(issueId)}
            disabled={task.busy || (selected.size >= 50 && !selected.has(issueId))} onChange={({target}) => setSelected(previous => {
              const next = new Set(previous);
              if (target.checked) next.add(issueId);
              else next.delete(issueId);
              return next;
            })}/>{key}</label>
          <span>{t('plans.dateRange',{start:dateOnly(patch.start),end:dateOnly(patch.end)})}</span>
        </li>)}</ul>}
        {!!preview.unscheduled.length && <ul className="plans-settings-rows">{preview.unscheduled.map(({issueId,key,reason}) => <li key={issueId}>
          <Link className="plans-schedule-key" dir="ltr" to={issuePage(key)}>{key}</Link><span className="plans-warning">{t(scheduleReasons[reason])}</span>
        </li>)}</ul>}
      </>}
      <Notice error={task.error}/>
      <div className="issue-actions">
        <button className="btn" type="button" disabled={task.busy} onClick={dismiss}>{t('plans.cancel')}</button>
        <button className="btn" disabled={task.busy}>{t('plans.preview')}</button>
        <button className="btn primary" type="button" disabled={task.busy || !changes.length}
          onClick={() => {void task.run(async () => {updated(await stage(plan,scenario,changes));close();});}}>{t('plans.applyDraft')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function htmlAttribute(value:string) {
  return value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

export function ShareDialog({plan,scenarioId,settings,items,itemsPath,loadedCount,links,releases,close}: {
  plan:Plan; scenarioId:string; settings:PlanViewSettings; items:PlanWorkItem[]; itemsPath:string; loadedCount:number;
  links:PlanDependency[]; releases:readonly PlanRelease[]; close:() => void;
}) {
  const text = useText();
  const {t} = text;
  const task = useTask();
  const linkInput = useRef<HTMLInputElement>(null);
  const url = window.location.href;
  const embed = window.location.origin + '/api' + planUrl(plan.id) + '/embed' + scenarioParams(scenarioId);
  const frame = '<iframe src="' + htmlAttribute(embed) + '" title="' + htmlAttribute(plan.name) + '" width="100%" height="640" loading="lazy"></iframe>';
  async function copyLink() {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(url);
        return;
      }
    } catch {
      linkInput.current?.focus();
    }
    linkInput.current?.select();
    if (!document.execCommand('copy')) throw new RequestError('PLAN_CLIPBOARD',400);
  }
  async function image() {
    if (items.length > 1000) throw new RequestError('PLAN_IMAGE_TOO_LARGE',422);
    if (!(await get<{allowed:boolean}>(planUrl(plan.id) + '/export-policy')).allowed)
      throw new RequestError('POLICIES_EXPORT_DENIED',403);
    const selected = new Set(items.map(({id}) => id));
    const authorized = new Map<string,PlanWorkItem>();
    let read = 0;
    let cursor: string | undefined;
    do {
      const source = await page<PlanWorkItem>(itemsPath,cursor,{background:true});
      read += source.items.length;
      for (const item of source.items) if (selected.has(item.id)) authorized.set(item.id,item);
      cursor = source.nextCursor ?? undefined;
    } while (cursor && read < loadedCount && authorized.size < selected.size);
    if (!authorized.size) throw new RequestError('NOT_FOUND',404);
    await exportTimeline(plan.name,[...authorized.values()],settings,text,links,releases);
  }
  return <IssueDialog title={t('plans.share')} close={close}>
    <div className="stack">
      <p className="muted">{t('plans.sharingHelp')}</p>
      <Field label={t('plans.share')}><input dir="ltr" ref={linkInput} value={url} readOnly onFocus={({target}) => target.select()} data-initial-focus/></Field>
      <div className="plans-inline">
        <button className="btn" type="button" onClick={() => {void task.run(copyLink,'plans.copied');}}>
          <Icon name="copy"/>{t('plans.copyLink')}</button>
        <a className="btn" href={'/api' + planUrl(plan.id) + '/export.csv' + scenarioParams(scenarioId)} download>
          <Icon name="download"/>{t('plans.exportCsv')}</a>
        <button className="btn" type="button" disabled={!items.length || task.busy} onClick={() => {void task.run(image);}}>
          <Icon name="image"/>{t('plans.exportPng')}</button>
      </div>
      <Field label={t('plans.embed')} hint="plans.embedHelp"><textarea dir="ltr" rows={2} value={frame} readOnly onFocus={({target}) => target.select()}/></Field>
      <Notice error={task.error} success={task.success}/>
    </div>
  </IssueDialog>;
}
