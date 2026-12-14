import { useState } from 'react';
import { dashboardPageSizes, dashboardWidgetSchema, emptyDocument, type BoardSummary, type DashboardWidget, type DashboardWidgetSource } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { DocumentLimitNotice } from '../../ui/editor/DocumentLimit';
import { RichEditor } from '../../ui/editor/RichEditor';
import { usePages } from '../../ui/hooks';
import { projectBoardsPath, useBoardSprints } from '../boards/api';
import { useIssueOptions } from '../issues/api';
import { More } from '../issues/common';
import { VersionPicker } from '../releases/VersionPicker';
import { StatisticsField } from './StatisticsField';

export const widgetKinds = dashboardWidgetSchema.options.map(option => option.shape.kind.value).filter(kind => kind !== 'unavailable');

export function configureWidget(kind: DashboardWidget['kind'], id: string, column: number, source: DashboardWidgetSource = {kind: 'tql', q: ''}): DashboardWidget {
  const placement = {id, column};
  const base = {...placement, source};
  const period = {days: 30, interval: 'day'} as const;
  switch (kind) {
    case 'externalPage': return {id, column, kind, source: {kind: 'page', projectId: '', id: ''}};
    case 'results': return {...base, kind, fields: ['key', 'title', 'status']};
    case 'distribution': return {...base, kind, field: 'status', chart: 'pie'};
    case 'matrix': return {...base, kind, first: 'status', second: 'priority'};
    case 'averageAge':
    case 'createdResolved':
    case 'recentlyCreated':
    case 'resolutionTime':
    case 'timeToFirstResponse': return {...base, kind, ...period};
    case 'averageTimeInStatus':
    case 'averageTimesInStatus': return {...base, kind, ...period, statusId: ''};
    case 'timeSince': return {...base, kind, ...period, dateField: 'created'};
    case 'bubble': return {...base, kind, days: 30, sizeBy: 'participants'};
    case 'heatMap': return {...base, kind, field: 'priority'};
    case 'workloadPie': return {...base, kind, field: 'assignee', measure: 'remaining'};
    case 'calendar': return {...base, kind, dateField: 'due', includeVersions: true};
    case 'activity':
    case 'assigned':
    case 'inProgress':
    case 'labels':
    case 'voted':
    case 'watched': return {...base, kind};
    case 'favoriteFilters':
    case 'introduction':
    case 'projects':
    case 'quickLinks':
    case 'spacer':
    case 'unavailable': return {...placement, kind};
    case 'agileWallboard':
    case 'daysRemaining':
    case 'sprintBurndown':
    case 'sprintHealth': return {...placement, kind, boardId: ''};
    case 'roadMap': return {...placement, kind, days: 90, projectIds: []};
    case 'versionReport': return {...placement, kind, projectId: '', versionId: ''};
    case 'richText': return {...placement, kind, document: emptyDocument()};
  }
}

type Option = {id: string; name: string};
function Options({label, value, change, options, blank, required}: {
  label: string; value: string; change: (id: string) => void; options: readonly Option[]; blank?: string; required?: boolean;
}) {
  const {t} = useText();
  return <Field label={label}>
    <select value={value} required={required} onChange={event => change(event.target.value)}>
      <option value="">{blank ?? t('query.select')}</option>
      {!!value && !options.some(option => option.id === value) && <option value={value}>{t('dashboard.unavailableSelection')}</option>}
      {options.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
    </select>
  </Field>;
}

function ProjectOption({value, change, required}: {value: string; change: (id: string) => void; required?: boolean}) {
  const {t} = useText();
  const projects = usePages<Option>('/projects');
  return <div className="dashboard-picker-field">
    <Options label={t('query.project')} value={value} change={change} options={projects.items} required={required} />
    {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
    <Notice error={projects.error} />
  </div>;
}

function ProjectOptions({value, change, required}: {value: string[]; change: (projectIds: string[]) => void; required?: boolean}) {
  const {t} = useText();
  const projects = usePages<Option & {archived: boolean}>('/projects');
  const visible = projects.items.filter(project => !project.archived);
  const missing = value.filter(id => !visible.some(project => project.id === id));
  const options = [...visible, ...missing.map(id => ({id, name: t('dashboard.unavailableSelection')}))];
  return <fieldset className="dashboard-project-picker">
    <legend>{t('dashboard.projects')}</legend>
    {!value.length && <p className="muted">{t(required ? 'dashboard.pickProjects' : 'dashboard.allVisibleProjects')}</p>}
    {options.length > 0 && <div className="dashboard-project-options">
      {options.map(({id, name}) => (
        <label key={id} className="dashboard-check">
          <input type="checkbox" checked={value.includes(id)} disabled={value.length >= 24 && !value.includes(id)}
            onChange={event => change(event.currentTarget.checked ? [...value, id] : value.filter(item => item !== id))} />
          <span>{name}</span>
        </label>
      ))}
    </div>}
    {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
    <Notice error={projects.error} />
  </fieldset>;
}

function StatusOption({value, change}: {value: string; change: (id: string) => void}) {
  const {t} = useText();
  const [projectId, setProjectId] = useState('');
  const options = useIssueOptions(projectId || undefined);
  return <div className="field-row">
    <ProjectOption value={projectId} change={id => {setProjectId(id); change('');}} />
    <div className="dashboard-picker-field">
      <Options label={t('issues.field.status')} value={value} change={change} options={options.data?.statuses ?? []} required />
      <Notice error={options.error} />
    </div>
  </div>;
}

type BoardWidget = Extract<DashboardWidget, {kind: 'agileWallboard' | 'daysRemaining' | 'sprintHealth' | 'sprintBurndown'}>;
function BoardOptions({widget, change}: {widget: BoardWidget; change: (widget: DashboardWidget) => void}) {
  const {t} = useText();
  const boards = usePages<BoardSummary>('/boards');
  const known = boards.items.find(({id}) => id === widget.boardId);
  const sprints = useBoardSprints(known?.kind === 'kanban' ? undefined : widget.boardId, 0);
  return <div className="field-row">
    <div className="dashboard-picker-field">
      <Options label={t('boards.board')} value={widget.boardId} options={boards.items.filter(({kind}) => widget.kind === 'agileWallboard' || kind === 'scrum')}
        change={boardId => change({...widget, boardId, sprintId: undefined})} required />
      {boards.hasMore && <More busy={boards.busy} more={boards.more} />}
      <Notice error={boards.error} />
    </div>
    {!!widget.boardId && known?.kind !== 'kanban' && <div className="dashboard-picker-field">
      <Options label={t('boards.sprint')} value={widget.sprintId ?? ''} options={sprints.items}
        change={sprintId => change({...widget, sprintId: sprintId || undefined})} blank={t('dashboard.currentSprint')} />
      {sprints.hasMore && <More busy={sprints.busy} more={sprints.more} />}
      <Notice error={sprints.error} />
    </div>}
  </div>;
}

function VersionBoardOption({projectId, boardId, change}: {projectId: string; boardId?: string; change: (id?: string) => void}) {
  const {t} = useText();
  const boards = usePages<BoardSummary>(projectBoardsPath(projectId));
  return <div className="dashboard-picker-field">
    <Options label={t('boards.board')} value={boardId ?? ''} change={id => change(id || undefined)}
      options={boards.items.filter(({kind}) => kind === 'scrum')} blank={t('dashboard.projectWide')} />
    {boards.hasMore && <More busy={boards.busy} more={boards.more} />}
    <Notice error={boards.error} />
  </div>;
}

function Choice<K extends string>({label, value, options, change, display}: {
  label: string; value: K; options: readonly K[]; change: (value: K) => void; display: (value: K) => string;
}) {
  return <Field label={label}>
    <select value={value} onChange={event => change(options[event.target.selectedIndex]!)}>
      {options.map(option => <option key={option} value={option}>{display(option)}</option>)}
    </select>
  </Field>;
}

type QuickLinks = NonNullable<Extract<DashboardWidget, {kind: 'quickLinks'}>['links']>;
function QuickLinksOptions({links, change}: {links: QuickLinks; change: (links: QuickLinks) => void}) {
  const {t, number} = useText();
  return <fieldset className="dashboard-links-edit">
    <legend>{t('dashboard.quickLinks')}</legend>
    {!links.length && <p className="muted">{t('dashboard.linksDefault')}</p>}
    {links.map((row, index) => (
      <div className="dashboard-link-row" key={index}>
        <Input label={t('dashboard.linkLabel', {index: number(index + 1)})} value={row.label} maxLength={120} required
          onChange={event => change(links.map((link, position) => position === index ? {...link, label: event.target.value} : link))} />
        <Input dir="ltr" label={t('dashboard.linkUrl', {index: number(index + 1)})} value={row.href} maxLength={2048} required
          onChange={event => change(links.map((link, position) => position === index ? {...link, href: event.target.value} : link))} />
        <button type="button" className="btn" onClick={() => change(links.filter((_, position) => position !== index))}>{t('dashboard.removeLink')}</button>
      </div>
    ))}
    <button type="button" className="btn" disabled={links.length >= 20} onClick={() => change([...links, {label: '', href: ''}])}>
      {t('dashboard.addLink')}
    </button>
  </fieldset>;
}

export type GadgetField = {name: string; label?: string; kind?: string};

function DateFieldOption({widget, fields, change}: {
  widget: Extract<DashboardWidget, {kind: 'calendar' | 'timeSince'}>; fields: readonly GadgetField[]; change: (widget: DashboardWidget) => void;
}) {
  const {t} = useText();
  type DateField = NonNullable<typeof widget.dateField>;
  const builtin: Record<'created' | 'updated' | 'resolved' | 'due', string> = {
    created: t('issues.field.createdAt'), updated: t('issues.field.updatedAt'),
    resolved: t('issues.field.resolvedAt'), due: t('issues.field.dueDate'),
  };
  const options = Object.entries(builtin).map(([id, name]) => ({id, name}));
  for (const field of fields) if ((field.kind === 'date' || field.kind === 'datetime') && field.label && field.name.startsWith('cf['))
    options.push({id: field.name, name: field.label});
  return <Options label={t('dashboard.dateField')} value={widget.dateField ?? 'due'} options={options} required
    change={dateField => change({...widget, dateField: dateField as DateField})} />;
}

export function WidgetConfiguration({widget, change, fieldNames, fields}: {
  widget: DashboardWidget; change: (widget: DashboardWidget) => void;
  fieldNames: Record<string, string>; fields: readonly GadgetField[];
}) {
  const {number, t} = useText();
  return <>
    {'pageSize' in widget || ['results','assigned','activity','inProgress','voted','watched','favoriteFilters','projects'].includes(widget.kind)
      ? <Choice label={t('dashboard.pageSize')} value={String((widget as {pageSize?: number}).pageSize ?? 20)} options={dashboardPageSizes.map(String)}
        change={pageSize => change({...widget, pageSize: Number(pageSize) as typeof dashboardPageSizes[number]} as DashboardWidget)}
        display={size => number(Number(size))} /> : null}
    {'days' in widget && <Input label={t('dashboard.period')} type="number" min={1} max={365} required value={widget.days || ''}
      onChange={event => change({...widget, days: Number(event.target.value)})} />}
    {'interval' in widget && <Choice label={t('dashboard.interval')} value={widget.interval}
      options={widget.kind === 'createdResolved' ? ['day','week'] : ['day','week','month']}
      change={interval => change({...widget, interval} as DashboardWidget)} display={interval => t(`dashboard.${interval}`)} />}
    {(widget.kind === 'averageAge' || widget.kind === 'resolutionTime') && <Choice label={t('dashboard.unit')} value={widget.unit ?? 'days'}
      options={['hours','days','weeks','months','quarters','years']} change={unit => change({...widget, unit})}
      display={unit => t(`dashboard.unit.${unit}`)} />}
    {(widget.kind === 'averageTimeInStatus' || widget.kind === 'averageTimesInStatus') &&
      <StatusOption value={widget.statusId} change={statusId => change({...widget, statusId})} />}
    {widget.kind === 'bubble' && <div className="field-row">
      <Choice label={t('dashboard.sizeBy')} value={widget.sizeBy} options={['participants','votes']}
        change={sizeBy => change({...widget, sizeBy})} display={sizeBy => t(`dashboard.${sizeBy}`)} />
      <Choice label={t('dashboard.scale')} value={widget.scale ?? 'linear'} options={['linear','log']}
        change={scale => change({...widget, scale})} display={scale => t(`dashboard.${scale}`)} />
    </div>}
    {(widget.kind === 'agileWallboard' || widget.kind === 'daysRemaining' || widget.kind === 'sprintHealth' || widget.kind === 'sprintBurndown') &&
      <BoardOptions widget={widget} change={change} />}
    {widget.kind === 'projects' && <ProjectOptions value={widget.projectIds ?? []}
      change={projectIds => change({...widget, projectIds: projectIds.length ? projectIds : undefined})} />}
    {widget.kind === 'roadMap' && <ProjectOptions required value={widget.projectIds ?? (widget.projectId ? [widget.projectId] : [])}
      change={projectIds => change({...widget, projectId: undefined, projectIds})} />}
    {widget.kind === 'versionReport' && <ProjectOption value={widget.projectId} required change={projectId =>
      change({...widget, projectId, versionId: '', boardId: undefined})} />}
    {widget.kind === 'versionReport' && !!widget.projectId && <>
      <VersionPicker projectId={widget.projectId} label={t('releases.version')} value={widget.versionId ? [widget.versionId] : []}
        onChange={([versionId]) => change({...widget, versionId: versionId ?? ''})} />
      <VersionBoardOption projectId={widget.projectId} boardId={widget.boardId} change={boardId => change({...widget, boardId})} />
    </>}
    {(widget.kind === 'calendar' || widget.kind === 'timeSince') && <DateFieldOption widget={widget} fields={fields} change={change} />}
    {widget.kind === 'calendar' && <label className="dashboard-check">
      <input type="checkbox" checked={widget.includeVersions ?? true} onChange={event => change({...widget, includeVersions: event.target.checked})} />
      {t('dashboard.includeVersions')}
    </label>}
    {widget.kind === 'favoriteFilters' && <label className="dashboard-check">
      <input type="checkbox" checked={widget.showIssueCount !== false} onChange={event => change({...widget, showIssueCount: event.target.checked})} />
      {t('dashboard.showIssueCount')}
    </label>}
    {widget.kind === 'timeSince' && <label className="dashboard-check">
      <input type="checkbox" checked={widget.cumulative ?? false} onChange={event => change({...widget, cumulative: event.target.checked})} />
      {t('dashboard.cumulative')}
    </label>}
    {widget.kind === 'sprintBurndown' && <Choice label={t('dashboard.unit')} value={widget.unit ?? 'issues'}
      options={['issues', 'points']} change={unit => change({...widget, unit})} display={unit => t(`dashboard.unit.${unit}`)} />}
    {widget.kind === 'introduction' && <Field label={t('dashboard.widgetText')}>
      <textarea rows={4} maxLength={4000} value={widget.text ?? ''} onChange={event => change({...widget, text: event.target.value})} />
    </Field>}
    {widget.kind === 'quickLinks' && <QuickLinksOptions links={widget.links ?? []} change={links => change({...widget, links})} />}
    {widget.kind === 'spacer' && <Input label={t('dashboard.height')} type="number" min={24} max={480} required
      value={widget.height ?? 64} onChange={event => change({...widget, height: Number(event.target.value)})} />}
    {(widget.kind === 'heatMap' || widget.kind === 'workloadPie') &&
      <StatisticsField fieldNames={fieldNames} label={t('dashboard.field')} value={widget.field} change={field => change({...widget, field})} />}
    {widget.kind === 'workloadPie' && <Choice label={t('dashboard.workloadMeasure')} value={widget.measure}
      options={['original','remaining','spent']} change={measure => change({...widget, measure})} display={measure => t(`dashboard.measure.${measure}`)} />}
    {widget.kind === 'richText' && <div className="dashboard-rich-editor">
      <RichEditor label={t('dashboard.widgetText')} value={widget.document} onChange={document => change({...widget, document})} />
      <DocumentLimitNotice doc={widget.document} />
    </div>}
  </>;
}
