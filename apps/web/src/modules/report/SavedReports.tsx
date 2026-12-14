import {useEffect, useId, useRef, useState, type FormEvent, type ReactNode} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {
  idSchema, savedReportCreateSchema, savedReportDeleteSchema, savedReportDistributionCharts, savedReportKinds,
  savedReportTimelineCharts, savedReportUpdateSchema,
  type CustomFieldDefinition, type Project, type QuerySavedFilter, type SavedReport, type SavedReportData,
  type SavedReportInput, type SavedReportKind, type SavedReportSummary, type SavedReportWidget,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useProjectEvents, useReportFilterChanges} from '../../realtime';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {newId} from '../../ui/id';
import {Icon} from '../../ui/icon';
import {projectFields} from '../customfields/values';
import {StatisticsField, statisticsFieldLabel} from '../dashboard/StatisticsField';
import {Distribution, Matrix} from '../dashboard/WidgetData';
import {issuePage} from '../issues/api';
import {Chart} from './Chart';
import {reportDateFormat} from './dates';
import './saved-style.css';

const kinds = {
  distribution:'report.savedDistribution', timeline:'report.savedTimeline', matrix:'report.savedMatrix',
  count:'report.savedCount', results:'report.savedResults', activity:'report.savedActivity',
} satisfies Record<SavedReportKind,MessageKey>;
const charts = {
  bar:'report.savedBar',column:'report.savedColumn',pie:'report.savedPie',donut:'report.savedDonut',
  line:'report.savedLine',area:'report.savedArea',bars:'report.savedBars',
} satisfies Record<string,MessageKey>;
const filterSwitch = '__saved_filter';
const noFilters: QuerySavedFilter[] = [];
const sizes = [10,20,50] as const;
const pathFor = (project: string) => '/projects/' + project + '/reports/saved';

function widgetWithKind(kind: SavedReportKind, {id,name,source,width}: SavedReportWidget): SavedReportWidget {
  const common = {id,name,source,width};
  switch (kind) {
    case 'distribution': return {...common,kind,field:'status',chart:'bar'};
    case 'timeline': return {...common,kind,days:30,interval:'day',chart:'line'};
    case 'matrix': return {...common,kind,first:'status',second:'priority'};
    case 'results': case 'activity': return {...common,kind,pageSize:10};
    case 'count': return {...common,kind};
  }
}

function WidgetEditor({widget, index, size, fieldNames, filters, moreFields, moreFilters, change, move, remove}: {
  widget: SavedReportWidget; index: number; size: number; fieldNames: Record<string,string>; filters: QuerySavedFilter[];
  moreFields?: () => void; moreFilters?: () => void;
  change: (widget: SavedReportWidget) => void; move:(to: number) => void; remove:() => void;
}) {
  const {t,number} = useText();
  const heading = useId();
  const source = widget.source;
  const filterId = source.kind === 'filter' ? source.id : '';
  const count = widget.kind === 'results' || widget.kind === 'activity' ? widget.pageSize : undefined;
  const sourceMode = source.kind === 'filter' ? filterSwitch : 'tql';
  return <section className="saved-report-widget" aria-labelledby={heading} data-width={widget.width}>
    <header className="saved-report-card-head">
      <h3 id={heading}>{widget.name || t(kinds[widget.kind])}</h3>
      <div className="saved-report-move">
        <button className="btn saved-report-move-up" type="button" aria-disabled={!index}
          aria-label={t('report.savedEarlier')} onClick={() => {if (index>0) move(index-1);}}><Icon name="chevron"/></button>
        <button className="btn saved-report-move-down" type="button" aria-disabled={index===size-1}
          aria-label={t('report.savedLater')} onClick={() => {if (index<size-1) move(index+1);}}><Icon name="chevron"/></button>
        <button className="btn" type="button" onClick={remove}>{t('report.savedRemoveWidget')}</button>
      </div>
    </header>
    <div className="saved-report-settings">
      <Field label={t('report.savedWidgetName')}><input value={widget.name} required maxLength={120}
        onChange={event => change({...widget,name:event.target.value})} /></Field>
      <Field label={t('report.savedWidgetType')}><select value={widget.kind} onChange={event => {
        const kind = event.target.value as SavedReportKind;
        const name = widget.name === t(kinds[widget.kind]) ? t(kinds[kind]) : widget.name;
        change(widgetWithKind(kind,{...widget,name}));
      }}>{savedReportKinds.map(kind => <option key={kind} value={kind}>{t(kinds[kind])}</option>)}</select></Field>
      <Field label={t('report.savedWidth')}><select value={widget.width} onChange={event =>
        change({...widget,width:event.target.value === 'full' ? 'full' : 'half'})}>
        <option value="half">{t('report.savedHalf')}</option><option value="full">{t('report.savedFull')}</option>
      </select></Field>
      <Field label={t('report.savedSource')}><select value={sourceMode} onChange={event =>
        change({...widget,source:event.target.value === filterSwitch ? {kind:'filter',id:filters[0]?.id ?? ''} : {kind:'tql',q:''}})}>
        <option value="tql">{t('report.savedQuery')}</option><option value={filterSwitch}>{t('report.savedFilter')}</option>
      </select></Field>
      {source.kind==='tql' ? <Field label={t('report.savedQuery')} hint="report.savedQueryHint">
        <textarea dir="ltr" rows={2} value={source.q} maxLength={8192} onChange={event =>
          change({...widget,source:{kind:'tql',q:event.target.value}})} />
      </Field> : <>
        <Field label={t('report.savedFilter')}><select value={filterId} required onChange={event =>
          change({...widget,source:{kind:'filter',id:event.target.value}})}>
          {!filters.some(filter => filter.id===filterId) &&
            <option value={filterId} disabled>{t('report.savedUnavailableFilter')}</option>}
          {filters.map(filter => <option key={filter.id} value={filter.id}>{filter.name}</option>)}
        </select></Field>
        {moreFilters && <button className="btn" type="button" onClick={moreFilters}>{t('workspace.more')}</button>}
      </>}
      {widget.kind==='distribution' && <>
        <StatisticsField label={t('dashboard.field')} value={widget.field} fieldNames={fieldNames}
          change={field => change({...widget,field})} />
        <Field label={t('report.savedChartType')}><select value={widget.chart} onChange={event =>
          change({...widget,chart:event.target.value as typeof widget.chart})}>
          {savedReportDistributionCharts.map(chart => <option key={chart} value={chart}>{t(charts[chart])}</option>)}
        </select></Field>
      </>}
      {widget.kind==='matrix' && <>
        <StatisticsField label={t('dashboard.firstField')} value={widget.first} fieldNames={fieldNames}
          change={first => change({...widget,first})} />
        <StatisticsField label={t('dashboard.secondField')} value={widget.second} fieldNames={fieldNames}
          change={second => change({...widget,second})} />
      </>}
      {(widget.kind==='distribution' || widget.kind==='matrix') && moreFields &&
        <button className="btn" type="button" onClick={moreFields}>{t('workspace.more')}</button>}
      {widget.kind==='timeline' && <>
        <Field label={t('report.savedChartType')}><select value={widget.chart} onChange={event =>
          change({...widget,chart:event.target.value as typeof widget.chart})}>
          {savedReportTimelineCharts.map(chart => <option key={chart} value={chart}>{t(charts[chart])}</option>)}
        </select></Field>
        <Field label={t('report.savedDays')}><input type="number" min={1} max={365} required value={widget.days || ''}
          onChange={event => change({...widget,days:Number(event.target.value)})}/></Field>
        <Field label={t('report.savedInterval')}><select value={widget.interval} onChange={event =>
          change({...widget,interval:event.target.value==='week' ? 'week' : 'day'})}>
          <option value="day">{t('report.savedDay')}</option><option value="week">{t('report.savedWeek')}</option>
        </select></Field>
      </>}
      {(widget.kind==='results' || widget.kind==='activity') &&
        <Field label={t('report.savedPageSize')}><select value={count} onChange={event =>
          change({...widget,pageSize:Number(event.target.value) as typeof sizes[number]})}>
          {sizes.map(value => <option value={value} key={value}>{number(value)}</option>)}
        </select></Field>}
    </div>
  </section>;
}

function ReportEditor({initial, projectId, close, stored}: {
  initial?: SavedReport; projectId: string; close:() => void; stored:(report: SavedReport) => void;
}) {
  const {t,number} = useText();
  const task = useTask();
  const [name,setName] = useState(initial?.name ?? '');
  const [widgets,setWidgets] = useState(initial?.layout.widgets ?? []);
  const [message,setMessage] = useState('');
  const fields = usePages<CustomFieldDefinition>(widgets.some(widget =>
    widget.kind==='distribution' || widget.kind==='matrix') ? projectFields(projectId) : null);
  const filterList = usePages<QuerySavedFilter>(widgets.some(widget => widget.source.kind==='filter') ? '/query/filters' : null);
  const availableFilters = filterList.items.length ? filterList.items.filter(filter =>
    (filter.share.kind!=='project' && filter.share.kind!=='public') || !filter.share.id || filter.share.id===projectId) : noFilters;
  const fieldNames = Object.fromEntries(fields.items.map(field => ['cf['+field.id+']',field.name]));
  const path = pathFor(projectId);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => nameInput.current?.focus(),[]);

  function move(index: number, to: number) {
    const next = [...widgets];
    const [widget] = next.splice(index,1);
    next.splice(to,0,widget!);
    const focused = document.activeElement;
    setWidgets(next);
    if (focused instanceof HTMLButtonElement) requestAnimationFrame(() => focused.focus());
    setMessage(t('report.savedPosition',{position:number(to+1),total:number(next.length)}));
  }

  function add() {
    const kind = 'distribution';
    setWidgets(current => [...current,{
      id:newId(),name:t(kinds[kind]),kind,width:'half',field:'status',chart:'bar',source:{kind:'tql',q:''},
    }]);
  }

  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input:SavedReportInput = {name,layout:{widgets}};
    void task.run(async () => {
      const result = initial ? await send<SavedReport>(path+'/'+initial.id,'PATCH',savedReportUpdateSchema,{...input,revision:initial.revision})
        : await send<SavedReport>(path,'POST',savedReportCreateSchema,input);
      stored(result);
    });
  }

  return <form className="saved-report-editor" onSubmit={save}>
    <Field label={t('report.savedName')}><input required maxLength={120} ref={nameInput} value={name}
      onChange={event => setName(event.target.value)}/></Field>
    <Notice error={task.error} />
    {initial && task.error==='CONFLICT' && <p role="status" className="muted">{t('report.savedStale')}</p>}
    <p className="sr-only" aria-live="polite">{message}</p>
    <div className="saved-report-grid">
      {widgets.map((widget,index) => <WidgetEditor key={widget.id} widget={widget} index={index} size={widgets.length}
        fieldNames={fieldNames} filters={availableFilters}
        moreFields={fields.hasMore && !fields.busy ? fields.more : undefined}
        moreFilters={filterList.hasMore && !filterList.busy ? filterList.more : undefined}
        change={changed => setWidgets(current => current.map(item => item.id===changed.id ? changed : item))}
        move={to => move(index,to)} remove={() => setWidgets(current => current.filter(item => item.id!==widget.id))}/>)}
    </div>
    {!widgets.length && <p className="report-empty">{t('report.savedEmptyLayout')}</p>}
    <footer className="saved-report-actions">
      <button type="button" className="btn" onClick={add} disabled={task.busy || widgets.length>=12}>{t('report.savedAddWidget')}</button>
      <div>
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
      </div>
    </footer>
  </form>;
}

type WidgetView = SavedReportData['widgets'][number];

function dataNumber(value: unknown) { return typeof value==='number' ? value : 0; }
function dataText(value: unknown) { return typeof value==='string' ? value : ''; }

function ResultTable({label,headings,rows}: {label:string; headings:string[]; rows:ReactNode[][]}) {
  return <div className="report-table" role="region" tabIndex={0} aria-label={label}>
    <table aria-label={label}><thead><tr>{headings.map(heading => <th scope="col" key={heading}>{heading}</th>)}</tr></thead>
      <tbody>{rows.map((row,index) => <tr key={index}>{row.map((cell,column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}

function WidgetChart({widget,table}: {widget:WidgetView;table:boolean}) {
  const {t,locale,number,regionalFormats} = useText();
  const {rows,fieldNames} = widget.data;
  if (widget.kind==='matrix') return <Matrix widget={widget} data={widget.data} />;
  if (widget.kind==='distribution') {
    const field = statisticsFieldLabel(t,widget.field,fieldNames);
    if (!table && widget.chart==='column') return <Chart title={widget.name} x={field} y={t('dashboard.count')} whole
      series={[{label:t('dashboard.count'),mark:'bar'}]} rows={rows.map((row,index) => ({
        label:dataText(row.label) || t('dashboard.blank'),position:index,values:[dataNumber(row.count)],
      }))}/>;
    return <div className={widget.chart==='donut' && !table ? 'saved-report-donut' : undefined}>
      <Distribution widget={{field:widget.field,chart:widget.chart==='bar' ? 'bar' : 'pie'}}
        rows={rows} fieldNames={fieldNames} table={table}/>
    </div>;
  }
  if (widget.kind!=='timeline') return null;
  const format = reportDateFormat(locale, 'UTC', regionalFormats);
  const values = rows.map(row => ({day:format.day(dataText(row.day)),created:dataNumber(row.created),resolved:dataNumber(row.resolved)}));
  const created = t('report.savedCreated');
  const resolved = t('report.savedResolved');
  const date = t('report.savedDay');
  if (table) return <ResultTable label={widget.name} headings={[date,created,resolved]}
    rows={values.map(row => [row.day,number(row.created),number(row.resolved)])}/>;
  const mark = widget.chart==='bars' ? 'bar' : widget.chart;
  return <Chart title={widget.name} x={date} y={t('dashboard.count')} whole stackedBars={widget.chart==='bars'}
    series={[{label:created,mark},{label:resolved,mark}]} rows={values.map((row,index) => ({
      label:row.day,position:index,values:[row.created,row.resolved],
    }))}/>;
}

function WidgetCard({widget}: {widget:WidgetView}) {
  const {t,number,date} = useText();
  const heading = useId();
  const [table,setTable] = useState(false);
  const {rows,total,error} = widget.data;
  const chart = widget.kind==='timeline' || widget.kind==='distribution';
  const link = (row: typeof rows[number]) => (
    <Link className="saved-report-issue-key" dir="ltr" to={issuePage(dataText(row.key))}>{dataText(row.key)}</Link>
  );
  return <section className="saved-report-widget" data-width={widget.width} aria-labelledby={heading}>
    <header className="saved-report-card-head">
      <h3 id={heading}>{widget.name}</h3>
      {chart && !!rows.length && <div className="dashboard-view-toggle" role="group" aria-label={t('dashboard.view')}>
        <button type="button" aria-pressed={!table} onClick={() => setTable(false)}>{t('dashboard.chart')}</button>
        <button type="button" aria-pressed={table} onClick={() => setTable(true)}>{t('dashboard.table')}</button>
      </div>}
    </header>
    <Notice error={error}/>
    {!error && (widget.kind==='count' ? <strong className="saved-report-metric">{number(total ?? 0)}</strong>
      : !rows.length ? <p className="report-empty">{t('dashboard.noData')}</p>
        : widget.kind==='results' ? <>
          <ResultTable label={widget.name} headings={[t('report.issue'),t('issues.field.title'),t('issues.field.status')]}
            rows={rows.map(row => [link(row),dataText(row.title),dataText(row.status)])}/>
          {total!==undefined && total>rows.length && <p className="muted">
            {t('report.savedShown',{shown:number(rows.length),total:number(total)})}
          </p>}
        </> : widget.kind==='activity' ? <ol className="saved-report-activity">
          {rows.map((row,index) => <li key={index}>
            <div><strong>{dataText(row.actor)}</strong> <span>{t(row.field==='created' ? 'dashboard.issueCreated' :
              'report.savedEventChanged')}</span></div>
            <div>{link(row)} <span>{dataText(row.title)}</span></div>
            <time dateTime={dataText(row.at)}>{date(dataText(row.at))}</time>
          </li>)}
        </ol> : <WidgetChart widget={widget} table={table}/>)}
  </section>;
}

export function SavedReports({project}: {project:Project}) {
  const {t} = useText();
  const [params,setParams] = useSearchParams();
  const [mode,setMode] = useState<'new'|'edit'>();
  const [deleting,setDeleting] = useState(false);
  const [revision,refreshList] = useState(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const task = useTask();
  const confirm = useRef<HTMLDialogElement>(null);
  const canManage = project.actions.includes('report.manage');
  const path = pathFor(project.id);
  const list = usePages<SavedReportSummary>(path,revision);
  const requested = idSchema.safeParse(params.get('report'));
  const selected = requested.success ? requested.data : list.items[0]?.id;
  const initial = useResource<SavedReport>(mode==='edit' && selected ? path+'/'+selected : null);
  const content = useResource<SavedReportData>(selected && !mode ? path+'/'+selected+'/data' : null);
  const selectedName = list.items.find(item => item.id===selected)?.name ?? content.data?.name;

  useReportFilterChanges(project.id,mode ? undefined : selected,content.refresh);
  useEffect(() => () => clearTimeout(pending.current),[]);
  useEffect(() => {
    if (deleting) confirm.current?.showModal();
    else confirm.current?.close();
  },[deleting]);
  useProjectEvents(project.id,event => {
    if (event.type==='report.saved.changed') {
      refreshList(value => value+1);
      content.refresh();
    } else if (event.type.startsWith('issue.') || event.type==='permissions.changed') {
      if (!pending.current) pending.current = setTimeout(() => {
        pending.current = undefined;
        content.refresh();
      },500);
    }
  },() => {
    refreshList(value => value+1);
    content.refresh();
  });

  function choose(id: string | undefined) {
    const next = new URLSearchParams(params);
    if (id) next.set('report',id);
    else next.delete('report');
    setParams(next);
  }

  function close() {setMode(undefined);}
  function stored(report: SavedReport) {
    refreshList(value => value+1);
    choose(report.id);
    close();
  }

  function remove() {
    if (!content.data || !selected) return;
    void task.run(async () => {
      await send(path+'/'+selected,'DELETE',savedReportDeleteSchema,{revision:content.data?.revision});
      setDeleting(false);
      choose(undefined);
      refreshList(value => value+1);
    });
  }

  if (!project.actions.includes('report.view')) return <Notice error="FORBIDDEN"/>;
  return <section className="saved-report-page" aria-label={t('report.savedChoose')}>
    <header className="saved-report-toolbar">
      {!mode && <Field label={t('report.savedChoose')}>
        <select value={selected ?? ''} disabled={!list.items.length} onChange={event => choose(event.target.value)}>
          {!list.items.length && <option value="">{t('report.savedChoose')}</option>}
          {selected && !list.items.some(item => item.id===selected) && <option value={selected}>{selectedName ?? t('report.savedChoose')}</option>}
          {list.items.map(report => <option value={report.id} key={report.id}>{report.name}</option>)}
        </select>
      </Field>}
      {!mode && canManage && <div className="saved-report-buttons">
        <button type="button" className="btn primary" onClick={() => setMode('new')}>{t('report.savedNew')}</button>
        {content.data && <>
          <button type="button" className="btn" onClick={() => setMode('edit')}>{t('report.savedEdit')}</button>
          <button type="button" className="btn" onClick={() => {task.clear();setDeleting(true);}}>{t('report.savedDelete')}</button>
        </>}
      </div>}
    </header>
    <Notice error={list.error ?? (mode==='edit' ? initial.error : content.error)}/>
    {mode==='new' && <ReportEditor projectId={project.id} close={close} stored={stored}/>}
    {mode==='edit' && (initial.data ? <ReportEditor key={initial.data.id} initial={initial.data} projectId={project.id}
      close={close} stored={stored}/> : initial.error
      ? <button type="button" className="btn" onClick={close}>{t('workspace.cancel')}</button> : <Loading/>)}
    {!mode && !list.error && (!list.loaded || selected && !content.data && !content.error) && <Loading/>}
    {!mode && !selected && list.loaded && <p className="report-empty">{t('report.savedNoReports')}</p>}
    {!mode && content.data?.widgets.length===0 && <p className="report-empty">{t('report.savedEmptyReport')}</p>}
    {!mode && content.data && <div className="saved-report-grid">
      {content.data.widgets.map(widget => <WidgetCard key={widget.id} widget={widget}/>)}
    </div>}
    <dialog className="saved-report-dialog" ref={confirm} aria-label={t('report.savedDelete')} onCancel={event => {
      event.preventDefault();
      if (!task.busy) setDeleting(false);
    }}>
      <p>{t('report.savedDeleteConfirm',{name:selectedName ?? ''})}</p>
      <Notice error={task.error}/>
      <div className="saved-report-buttons">
        <button className="btn" type="button" disabled={task.busy} onClick={() => setDeleting(false)}>{t('workspace.cancel')}</button>
        <button className="btn danger" type="button" disabled={task.busy} onClick={remove}>{t('report.savedDelete')}</button>
      </div>
    </dialog>
  </section>;
}
