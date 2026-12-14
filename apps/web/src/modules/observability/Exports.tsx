import { useRef, useState, type FormEvent } from 'react';
import { observabilityExportRequestSchema, observabilityExportStateSchema, type ObservabilityExport, type Page, type Project } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { DateInput } from '../../ui/DateInput';
import { EmptyState, Field, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { adminPath, DateValue, ReadContent, Refreshed, StatusBadge } from './display';

const path = adminPath + '/exports';
const active = (item:ObservabilityExport) => item.state === 'queued' || item.state === 'running';
const watchExports = {interval:5_000,until:(page:Page<ObservabilityExport> | undefined) => !!page && !page.items.some(active)};

function localInstant(value: FormDataEntryValue | null) {
  return typeof value === 'string' && value !== '' ? new Date(value).toISOString() : undefined;
}

function ExportForm({close,created}: {close:()=>void;created:()=>void}) {
  const {t,number} = useText();
  const [selected,setSelected] = useState<string[]>([]);
  const [choose,setChoose] = useState(false);
  const projects = usePages<Project>(choose ? '/projects' : null);
  const available = projects.items.filter(project=>!project.archived);
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (choose && selected.length === 0) return;
    const data = new FormData(event.currentTarget);
    void task.run(async()=>{
      await send<ObservabilityExport>(path,'POST',observabilityExportRequestSchema,{
        projectIds:choose ? selected : undefined,
        since:localInstant(data.get('since')),
        runAt:localInstant(data.get('runAt')),
      });
      created();
    });
  }
  return <form className="panel obs-export-form" onSubmit={submit} aria-labelledby="obs-export-create">
    <h2 id="obs-export-create">{t('observability.exportNew')}</h2>
    <fieldset className="obs-project-option">
      <legend>{t('observability.exportSelection')}</legend>
      <label><input type="radio" name="exports-project-mode" checked={!choose} onChange={()=>setChoose(false)} autoFocus/>{t('observability.allProjects')}</label>
      <label><input type="radio" name="exports-project-mode" checked={choose} onChange={()=>setChoose(true)}/>{t('observability.chooseProjects')}</label>
    </fieldset>
    {choose && <div className="obs-project-select">
      <ReadContent ready={projects.loaded} error={projects.error}>
        {available.length ? <ul className="obs-project-options">{available.map(project=><li key={project.id}>
          <label><input type="checkbox" checked={selected.includes(project.id)}
            disabled={selected.length >= 100 && !selected.includes(project.id)}
            onChange={event=>{
              const checked = event.currentTarget.checked;
              setSelected(previous=>checked ? [...previous,project.id] : previous.filter(id=>id!==project.id));
            }}/><span>{project.name}</span><code dir="ltr">{project.key}</code></label>
        </li>)}</ul> : <p className="muted">{t('observability.noProjects')}</p>}
        <div className="obs-tools">
          <p className="muted" aria-live="polite">{t('observability.selectedProjects',{count:number(selected.length)})}</p>
          {projects.hasMore && <button className="btn" type="button" disabled={projects.busy} onClick={projects.more}>{t('workspace.more')}</button>}
        </div>
      </ReadContent>
    </div>}
    <div className="obs-form-dates">
      <DateInput name="since" kind="datetime" label={t('observability.exportSince')} hint={t('observability.localTime')}/>
      <DateInput name="runAt" kind="datetime" label={t('observability.exportAt')} hint={t('observability.runAtHint')}/>
    </div>
    {task.error === 'NOT_FOUND' ? <p role="alert" className="notice error">{t('observability.exportProjectsUnavailable')}</p>
      : <Notice error={task.error}/>}
    <div className="button-row">
      <button className="btn primary" type="submit" disabled={task.busy || (choose && selected.length === 0)}>{t('observability.exportRun')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

export function Exports() {
  const {t,number,date} = useText();
  const [showForm,setShowForm] = useState(false);
  const [filter,setFilter] = useState('');
  const [version,refresh] = useState(0);
  const [queued,setQueued] = useState(false);
  const list = usePages<ObservabilityExport>(path + (filter ? '?' + new URLSearchParams({state:filter}) : ''),version,{polling:watchExports});
  const task = useTask();
  const newExport = useRef<HTMLButtonElement>(null);
  function close() {
    setShowForm(false);
    newExport.current?.focus();
  }
  return <>
    <p className="obs-profile-intro muted">{t('observability.exportHelp')}</p>
    <div className="obs-tools">
      <button className="btn primary" type="button" ref={newExport} aria-expanded={showForm} onClick={()=>{
        task.clear();
        setQueued(false);
        setShowForm(open=>!open);
      }}><Icon name="plus"/>{t('observability.exportNew')}</button>
      <Refreshed onRefresh={()=>refresh(v=>v+1)}/>
    </div>
    {showForm && <ExportForm close={close} created={()=>{
      setFilter('');
      refresh(v=>v+1);
      setQueued(true);
      close();
    }}/>}
    <Notice error={task.error} success={task.success ?? (queued ? 'observability.exportCreated' : undefined)}/>
    <div className="obs-filter">
      <Field label={t('observability.exportState')}>
        <select value={filter} onChange={event=>setFilter(event.currentTarget.value)}>
          <option value="">{t('observability.allStates')}</option>
          {observabilityExportStateSchema.options.map(state=><option key={state} value={state}>{t(`observability.state.${state}`)}</option>)}
        </select>
      </Field>
    </div>
    <ReadContent ready={list.loaded} error={list.error}>
      {list.items.length ? <div className="table-panel obs-table"><table aria-label={t('observability.exportsTitle')}>
        <thead><tr><th scope="col">{t('observability.exportCreatedAt')}</th><th scope="col">{t('observability.exportSelection')}</th>
          <th scope="col">{t('observability.status')}</th><th scope="col">{t('observability.exportRows')}</th><th scope="col">{t('observability.options')}</th></tr></thead>
        <tbody>{list.items.map(item=><tr key={item.id}>
          <th scope="row"><DateValue value={item.createdAt}/>
            {item.scheduledAt > item.createdAt && <small className="obs-cell-note muted">
              {t('observability.exportScheduled')} <time dateTime={item.scheduledAt}>{date(item.scheduledAt)}</time>
            </small>}
          </th>
          <td data-label={t('observability.exportSelection')}>{item.projectCount ? number(item.projectCount) : t('observability.allProjectScope')}</td>
          <td data-label={t('observability.status')}><StatusBadge state={item.state}/>
            {item.failure && <small className="obs-cell-note muted">{t(`observability.failure.${item.failure}`)}</small>}
          </td>
          <td data-label={t('observability.exportRows')}>{number(item.rowCount)}</td>
          <td className="obs-actions">{item.state === 'completed' && <a className="btn" download
            href={'/api' + path + '/' + item.id + '/download'}>{t('observability.downloadCsv')}</a>}
            {active(item) && <button className="btn" type="button" disabled={task.busy} onClick={()=>{
              if (window.confirm(t('observability.confirmCancel'))) void task.run(async()=>{
                await command(path + '/' + item.id,'DELETE');
                setQueued(false);
                newExport.current?.focus();
                refresh(v=>v+1);
              },'observability.exportCancelled');
            }}>{t('observability.cancelExport')}</button>}
          </td>
        </tr>)}</tbody>
      </table></div> : <EmptyState icon="archive" title={t(filter ? 'observability.exportNoMatches' : 'observability.exportNone')}
        hint={t(filter ? 'observability.exportNoMatchesHelp' : 'observability.exportNoneHelp')}/>}
      {list.hasMore && <button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </ReadContent>
  </>;
}
