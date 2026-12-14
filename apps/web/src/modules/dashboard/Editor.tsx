import {useSitePresentation} from '../admin-settings/presentation';
import { useRef, useState } from 'react';
import {
  customStatisticsFieldSchema, dashboardWidgetSchema, queryExportColumn, queryFilterShareSchema,
  type Dashboard, type DashboardCreate, type DashboardWidget, type DashboardWidgetSource, type ExternalLink, type QueryFilterShare, type QuerySavedFilter,
} from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { newId } from '../../ui/id';
import { IssueDialog, More } from '../issues/common';
import { DashboardChartPrompt } from '../ai-drafts/DashboardChartPrompt';
import { QueryEditor } from '../query/QueryEditor';
import { copyDashboard, createDashboard } from './api';
import { columnLabel, StatisticsField } from './StatisticsField';
import { configureWidget, WidgetConfiguration, widgetKinds, type GadgetField } from './WidgetConfiguration';

const shareKinds = ['private', 'project', 'group', 'all', 'public'] as const;
export const shareLabel = (kind: QueryFilterShare['kind']) => kind === 'all' ? 'query.allUsers' : `query.${kind}` as const;

export function DashboardSettings({ draft, set, system, hideLayout }: {
  draft: DashboardCreate; set: (patch: Partial<DashboardCreate>) => void; system?: boolean; hideLayout?: boolean;
}) {
  const { number, t } = useText();
  const { name, share, columns } = draft;
  const target = 'id' in share ? share.id ?? '' : '';
  const options = usePages<{ id: string; name: string }>(
    !system && (share.kind === 'project' || share.kind==='public') ? '/projects' : share.kind === 'group' ? '/query/groups' : null,
  );
  return (
    <div className="dashboard-settings">
      <Input label={t('dashboard.name')} value={name} onChange={event => set({ name: event.target.value })} maxLength={120} required />
      <div>
        <Field label={t('query.share')}>
          <select value={share.kind} onChange={event => {
            const kind = event.target.value as QueryFilterShare['kind'];
            set({ share: kind === 'group' || kind === 'project' ? { kind, id: '' } : { kind } });
          }}>
            {(system ? ['all', 'public'] as const : shareKinds).map(kind => <option key={kind} value={kind}>{t(shareLabel(kind))}</option>)}
          </select>
        </Field>
      </div>
      {!system && (share.kind === 'project' || share.kind === 'group' || share.kind==='public') && (
        <div>
          <Field label={t(share.kind==="public" ? "query.project" : `query.${share.kind}`)}>
            <select value={target} required={share.kind!=='public'} onChange={event => set({
              share:share.kind==='public' && !event.target.value ? {kind:'public'} : {kind:share.kind,id:event.target.value},
            })}>
              <option value="">{t(share.kind==='public' ? 'query.all' : 'query.select')}</option>
              {target && !options.items.some(option => option.id === target) && <option value={target}>{t('dashboard.unavailableSelection')}</option>}
              {options.items.map(({ id, name: label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </Field>
          {options.hasMore && <More busy={options.busy} more={options.more} />}
          <Notice error={options.error} />
        </div>
      )}
      {!hideLayout && <Field label={t('dashboard.layout')}>
        <select value={columns} onChange={event => {
          const next = Number(event.target.value) as DashboardCreate['columns'];
          set({
            columns: next,
            widgets: draft.widgets.map(widget => widget.column < next ? widget : { ...widget, column: next - 1 }),
          });
        }}>
          {([1, 2, 3] as const).map(value => <option key={value} value={value}>{number(value)}</option>)}
        </select>
      </Field>}
    </div>
  );
}

export function NewDashboard({
  close, created,
}: {
  close: () => void; created: (id: string) => void;
}) {
  const { t } = useText();
  const task = useTask();
  const {settings} = useSitePresentation();
  const [draft, setDraft] = useState<DashboardCreate>(() => ({
    name: '', columns: 2, share: {kind: settings?.shareByDefault ? 'all' : 'private'}, widgets: [],
  }));
  const validShare = queryFilterShareSchema.safeParse(draft.share).success;
  return (
    <IssueDialog title={t('dashboard.new')} close={close}>
      <form className="stack dashboard-dialog-form" onSubmit={event => {
        event.preventDefault();
        void task.run(async () => {
          const dashboard = await createDashboard(draft);
          created(dashboard.id);
        });
      }}>
        <DashboardSettings draft={draft} set={patch => setDraft(before => ({ ...before, ...patch }))} />
        <Notice error={task.error} />
        <div className="dashboard-dialog-actions">
          <button className="btn" type="button" onClick={close}>{t('workspace.cancel')}</button>
          <button className="btn primary" disabled={task.busy || !draft.name.trim() || !validShare}>{t('dashboard.new')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

type ExternalPageWidget = Extract<DashboardWidget, {kind: 'externalPage'}>;

function PageSource({source, change}: {
  source: ExternalPageWidget['source']; change: (source: ExternalPageWidget['source']) => void;
}) {
  const {t} = useText();
  const projects = usePages<{id: string; name: string}>('/projects');
  const pages = usePages<ExternalLink>(source.projectId ? '/projects/' + source.projectId + '/pages' : null);
  return <>
    <Field label={t('query.project')}>
      <select required value={source.projectId} onChange={event => change({kind: 'page', projectId: event.target.value, id: ''})}>
        <option value="">{t('query.select')}</option>
        {source.projectId && !projects.items.some(project => project.id === source.projectId) && (
          <option value={source.projectId}>{t('dashboard.externalPageUnavailable')}</option>
        )}
        {projects.items.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
    </Field>
    {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
    <Notice error={projects.error} />
    {source.projectId && <>
      <Field label={t('dashboard.externalPage')}>
        <select required value={source.id} onChange={event => change({...source, id: event.target.value})}>
          <option value="">{t('query.select')}</option>
          {source.id && !pages.items.some(page => page.id === source.id) && (
            <option value={source.id}>{t('dashboard.externalPageUnavailable')}</option>
          )}
          {pages.items.map(page => <option key={page.id} value={page.id}>{page.title}</option>)}
        </select>
      </Field>
      {pages.hasMore && <More busy={pages.busy} more={pages.more} />}
      {pages.loaded && !pages.items.length && <p className="muted">{t('dashboard.externalPageEmpty')}</p>}
      <Notice error={pages.error} />
    </>}
  </>;
}

export function CopyDashboard({dashboard, label, close, created}: {
  dashboard: Dashboard; label: string; close: () => void; created: (id: string) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [draft, setDraft] = useState<DashboardCreate>(() => ({
    name: t('dashboard.copyName', {name: label.slice(0, 100)}), share: {kind: 'private'}, columns: dashboard.columns, widgets: [],
  }));
  const valid = draft.name.trim() && queryFilterShareSchema.safeParse(draft.share).success;
  return <IssueDialog title={t('dashboard.copy')} close={close}>
    <form className="stack dashboard-dialog-form" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        const result = await copyDashboard(dashboard.id, {name: draft.name, share: draft.share});
        created(result.id);
      });
    }}>
      <DashboardSettings draft={draft} hideLayout set={patch => setDraft(before => ({...before, ...patch}))} />
      <Notice error={task.error} />
      <div className="dashboard-dialog-actions">
        <button className="btn" type="button" onClick={close}>{t('workspace.cancel')}</button>
        <button className="btn primary" disabled={task.busy || !valid}>{t('dashboard.copy')}</button>
      </div>
    </form>
  </IssueDialog>;
}

export function WidgetEditor({ existing, column, dashboardId, close, save }: {
  existing?: DashboardWidget; column: number; dashboardId:string; close: () => void; save: (widget: DashboardWidget) => void;
}) {
  const { t } = useText();
  const form = useRef<HTMLFormElement>(null);
  const [widget, setWidget] = useState<DashboardWidget>(() => existing ?? configureWidget('results', newId(), column));
  const dimensions = useResource<{fields: GadgetField[]}>(
    ['distribution', 'matrix', 'heatMap', 'workloadPie', 'timeSince', 'calendar'].includes(widget.kind) ? '/query/suggestions' : null,
  );
  const fieldNames = Object.fromEntries((dimensions.data?.fields ?? [])
    .flatMap(({name, label}) => label && customStatisticsFieldSchema.safeParse(name).success ? [[name, label]] : []));
  const [error, setError] = useState<string>();
  const filters = usePages<Pick<QuerySavedFilter, 'id' | 'name'>>(widget.source?.kind === 'filter' ? '/query/filters' : null);
  const currentFilter = widget.source?.kind === 'filter' ? widget.source.id : '';
  function setSource(source: DashboardWidgetSource) {
    if (widget.source && widget.kind !== 'externalPage') setWidget({...widget, source});
  }
  const missingRoadMapProject = widget.kind === 'roadMap' && !widget.projectId && !widget.projectIds?.length;
  return (
    <IssueDialog title={t(existing ? 'dashboard.editWidget' : 'dashboard.addWidget')} close={close}>
      <form className="stack dashboard-dialog-form" ref={form} onSubmit={event => {
        event.preventDefault();
        const parsed = dashboardWidgetSchema.safeParse(widget);
        if (!parsed.success || missingRoadMapProject) return setError('INVALID_INPUT');
        save(parsed.data);
      }}>
        {!existing&&<DashboardChartPrompt dashboardId={dashboardId} apply={generated=>{
          setWidget(current=>({...generated,id:current.id,column:current.column}));
          setError(undefined);
        }}/>}
        <Field label={t('dashboard.widgetType')}>
          <select value={widget.kind} onChange={event => {
            const kind = event.target.value as DashboardWidget['kind'];
            const { id, column: placement, source } = widget;
            setWidget(configureWidget(kind, id, placement, source?.kind === 'page' ? undefined : source));
          }}>
            {widget.kind === 'unavailable' && <option value="unavailable" disabled>{t('dashboard.unavailable')}</option>}
            {widgetKinds.map(kind => <option key={kind} value={kind}>{t(`dashboard.${kind}`)}</option>)}
          </select>
        </Field>
        {widget.kind === 'externalPage' ? <PageSource source={widget.source} change={source => setWidget({...widget, source})} /> : <>
        {widget.source && <Field label={t('dashboard.source')}>
          <select value={widget.source.kind} onChange={event =>
            setSource(event.target.value === 'filter' ? { kind: 'filter', id: '' } : { kind: 'tql', q: '' })}>
            <option value="tql">{t('query.language')}</option>
            <option value="filter">{t('dashboard.selectFilter')}</option>
          </select>
        </Field>}
        {widget.source?.kind === 'tql' && (
          <QueryEditor value={widget.source.q} change={q => setSource({kind: 'tql', q})}
            run={() => form.current?.requestSubmit()} />
        )}
        {widget.source?.kind === 'filter' && (
          <div>
            <Field label={t('dashboard.selectFilter')}>
              <select value={currentFilter} required onChange={event => setSource({kind: 'filter', id: event.target.value})}>
                <option value="">{t('query.select')}</option>
                {currentFilter && !filters.items.some(option => option.id === currentFilter) && (
                  <option value={currentFilter}>{t('dashboard.missingFilter')}</option>
                )}
                {filters.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </Field>
            {filters.hasMore && <More busy={filters.busy} more={filters.more} />}
            {filters.loaded && !filters.items.length && <p className="muted">{t('query.none')}</p>}
            <Notice error={filters.error} />
          </div>
        )}</>}
        {widget.kind === 'results' && (
          <fieldset className="dashboard-columns-options">
            <legend>{t('issues.columns')}</legend>
            {queryExportColumn.options.map(field => (
              <label key={field}>
                <input type="checkbox" checked={widget.fields.includes(field)} onChange={event => {
                  setWidget({
                    ...widget,
                    fields: event.target.checked ? [...widget.fields, field] : widget.fields.filter(value => value !== field),
                  });
                }} />
                {t(columnLabel(field))}
              </label>
            ))}
          </fieldset>
        )}
        {widget.kind === 'distribution' && (
          <div className="field-row">
            <StatisticsField fieldNames={fieldNames} label={t('dashboard.field')} value={widget.field} change={field => setWidget({ ...widget, field })} />
            <Field label={t('dashboard.chart')}>
              <select value={widget.chart} onChange={event => setWidget({ ...widget, chart: event.target.value === 'pie' ? 'pie' : 'bar' })}>
                <option value="pie">{t('dashboard.pie')}</option>
                <option value="bar">{t('dashboard.bar')}</option>
              </select>
            </Field>
          </div>
        )}
        {widget.kind === 'matrix' && (
          <div className="field-row">
            <StatisticsField fieldNames={fieldNames} label={t('dashboard.firstField')} value={widget.first} change={first => setWidget({ ...widget, first })} />
            <StatisticsField fieldNames={fieldNames} label={t('dashboard.secondField')} value={widget.second} change={second => setWidget({ ...widget, second })} />
          </div>
        )}
        <WidgetConfiguration widget={widget} change={setWidget} fieldNames={fieldNames} fields={dimensions.data?.fields ?? []} />
        <Notice error={error} />
        <div className="dashboard-dialog-actions">
          <button className="btn" type="button" onClick={close}>{t('workspace.cancel')}</button>
          <button className="btn primary" disabled={missingRoadMapProject}>{t(existing ? 'query.saveChanges' : 'dashboard.addWidget')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}
