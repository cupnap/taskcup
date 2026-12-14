import {useId, useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {idSchema, type Project, type WorklogTimesheet} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Field, Loading, Notice, Title} from '../../ui/components';
import {calendarDay, CalendarInput, formatCalendarDay} from '../../ui/DateTimeInput';
import {Icon} from '../../ui/icon';
import {issuePage, useIssueProjects} from '../issues/api';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {useWorklogDuration, useWorklogSettings} from './presentation';
import {PageControls, useTimePage} from './worklog-pages';

function shiftWeek(week: string, days: number) {
  const date = new Date(week + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  const result = date.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(result) && result >= '0001-01-01' ? result : week;
}

export function Timesheet() {
  const {t, locale, dateOnly} = useText();
  const sheetHint = useId();
  const {projectVersion} = useSession();
  const [params, setParams] = useSearchParams();
  const week = params.get('week') ?? '';
  const selected = params.get('projectId') ?? '';
  const projectId = idSchema.safeParse(selected);
  const [dateError, setDateError] = useState(false);
  const projects = useIssueProjects(projectVersion);
  const settings = useWorklogSettings();
  const endpoint = '/worklog/timesheet?' + new URLSearchParams([
    ...(week ? [['week', week]] : []), ...(projectId.success ? [['projectId', projectId.data]] : []),
  ]);
  const data = useTimePage<WorklogTimesheet>(endpoint);
  const duration = useWorklogDuration(settings.data);
  const current = data.data?.week;
  const final = data.data?.days.at(-1);
  const period = current && final ? dateOnly(current) + ' – ' + dateOnly(final) : null;
  const projectChoice = projects.items.some(row => row.id === selected);
  function choose(fields: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(fields))
      if (value) next.set(name, value);
      else next.delete(name);
    setParams(next);
  }
  function projectOption(project: Project) {
    return <option key={project.id} value={project.id}>{project.name}</option>;
  }

  return <section className="worklog-timesheet stack">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="worklog.timesheet" /></HeaderContextSlot>
    <Title title={t('worklog.timesheet')} />
    <div className="worklog-timesheet-toolbar">
      <Field label={t('worklog.project')}>
        <select value={selected} onChange={event => choose({projectId: event.target.value})}>
          <option value="">{t('worklog.allProjects')}</option>
          {projectId.success && !projectChoice && <option value={selected}>{t('worklog.project')}</option>}
          {projects.items.map(projectOption)}
        </select>
      </Field>
      {projects.hasMore && <button type="button" className="btn" onClick={projects.more} disabled={projects.busy}>{t('workspace.more')}</button>}
      <button type="button" className="btn" onClick={() => choose({week: ''})}>{t('worklog.currentWeek')}</button>
      {current && <form className="worklog-week-input" key={current} onSubmit={event => {
        event.preventDefault();
        const day = calendarDay(new FormData(event.currentTarget).get('week'), locale);
        setDateError(!day);
        if (day) choose({week: day});
      }}>
        <CalendarInput label={t('worklog.week')} name="week" day={current} />
        <button type="submit" className="btn">{t('worklog.chooseWeek')}</button>
      </form>}
    </div>
    <Notice error={dateError ? 'INVALID_INPUT' : projects.error ?? data.error ?? settings.error} />
    {!data.data && !data.error && <Loading />}
    {data.data && current && <>
      <header className="worklog-week">
        <button type="button" className="icon-btn worklog-previous" aria-label={t('worklog.previousWeek')}
          onClick={() => choose({week: shiftWeek(current, -7)})}><Icon name="chevron" /></button>
        <h2>{period}</h2>
        <button type="button" className="icon-btn worklog-next" aria-label={t('worklog.nextWeek')}
          onClick={() => choose({week: shiftWeek(current, 7)})}><Icon name="chevron" /></button>
        <div className="worklog-week-total">
          <span>{t('worklog.weekTotal')}</span><strong>{duration(data.data.totalSeconds)}</strong>
        </div>
      </header>
      {data.data.items.length ? <>
        <p className="worklog-sheet-hint" id={sheetHint}>{t('worklog.sheetHint')}</p>
        <div className="worklog-table-scroll worklog-sheet-scroll" role="region" aria-label={t('worklog.timesheet')}
          aria-describedby={sheetHint} tabIndex={0}>
          <table className="worklog-table worklog-sheet" aria-label={t('worklog.timesheet')}>
            <thead><tr>
              <th scope="col">{t('worklog.issue')}</th>
              {data.data.days.map(day => <th scope="col" key={day} data-number>
                <time dateTime={day}>{formatCalendarDay(day, locale, {weekday: 'short', year: undefined})}</time>
              </th>)}
              <th scope="col" data-number>{t('worklog.total')}</th>
            </tr></thead>
            <tbody>
              {data.data.items.map(row => <tr key={row.id}>
                <th scope="row">
                  <Link className="worklog-issue-ref" to={issuePage(row.key)}><code>{row.key}</code><span>{row.title}</span></Link>
                </th>
                {row.seconds.map((seconds, i) => <td key={data.data?.days[i]} data-number>{duration(seconds || null)}</td>)}
                <td data-number>{duration(row.totalSeconds)}</td>
              </tr>)}
            </tbody>
            <tfoot><tr>
              <th scope="row">{t('worklog.total')}</th>
              {data.data.dayTotals.map((seconds, i) => <td key={data.data?.days[i]} data-number>{duration(seconds)}</td>)}
              <td data-number>{duration(data.data.totalSeconds)}</td>
            </tr></tfoot>
          </table>
        </div>
        <PageControls {...data} />
      </> : <EmptyState icon="clock" title={t('worklog.noTimesheet')} hint={t('worklog.noTimesheetHint')} />}
    </>}
  </section>;
}
