import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { createNumericDateFormat, localizedDateTimeFormat, safeHref, type DashboardWidget, type DashboardWidgetData } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { dateValue } from '../../ui/calendar-value';
import { Loading, Notice } from '../../ui/components';
import { RichView } from '../../ui/editor/view/RichView';
import { Icon } from '../../ui/icon';
import { useResource } from '../../ui/hooks';
import { workspaceBoardPath } from '../boards/BoardDirectory';
import { issuePage, projectPath } from '../issues/api';
import { projectReleasesPath } from '../releases/VersionPicker';
import { Bubbles, MetricChart, SeriesChart } from './GadgetCharts';
import { countOf, textOf, useCalendar, type Row } from './WidgetPresentation';
import { dashboardWidgetPath, type DashboardGadgetView } from './api';

function DashboardLinks({children}: {children: ReactNode}) {
  return <ul className="dashboard-gadget-links">{children}</ul>;
}

function SprintDetails({widget, row}: {widget: Extract<DashboardWidget, {kind: 'daysRemaining' | 'sprintHealth'}>; row: Row}) {
  const {day} = useCalendar();
  const {locale, t, number} = useText();
  const end = textOf(row.endDate);
  const sprintId = textOf(row.sprintId);
  const estimate = countOf(row.total);
  const complete = countOf(row.completed);
  const metrics = [{key: 'todo', label: t('dashboard.todo')}, {key: 'inProgress', label: t('dashboard.inProgressShort')}, {key: 'done', label: t('dashboard.resolved')}];
  const progress = estimate > 0 ? [estimate - complete, 0, complete] : metrics.map(({key}) => countOf(row[key]));
  return <>
    <div className="dashboard-sprint-head">
      <Link to={workspaceBoardPath(widget.boardId) + (sprintId ? '?' + new URLSearchParams({sprint: sprintId}) : '')}>{textOf(row.name)}</Link>
      {end && <time dateTime={end}>{day(end)}</time>}
    </div>
    {typeof row.daysRemaining === 'number' && <p className="dashboard-kpi">
      <strong>{number(row.daysRemaining)}</strong><span>{t('dashboard.daysLeftLabel')}</span>
    </p>}
    {widget.kind === 'sprintHealth' && <>
      <div className="dashboard-progress" aria-hidden="true">
        {progress.map((value, index) => <i key={index} style={{flexGrow: Math.max(0, value), backgroundColor: `var(--dashboard-series-${[3,2,1][index]})`}} />)}
      </div>
      <dl className="dashboard-stat-pairs">
        {metrics.map(({key, label}) => <div key={key}><dt>{label}</dt><dd>{number(countOf(row[key]))}</dd></div>)}
        <div><dt>{t('dashboard.blocked')}</dt><dd>{number(countOf(row.blocked))}</dd></div>
        {typeof row.scopeChange === 'number' && <div><dt>{t('dashboard.scopeChange')}</dt>
          <dd>{new Intl.NumberFormat(locale, {style: 'percent', maximumFractionDigits: 1}).format(row.scopeChange / 100)}</dd></div>}
        {estimate > 0 &&
          <div><dt>{t('dashboard.completedEstimate')}</dt>
            <dd>{t('dashboard.amountFraction', {done: number(complete), total: number(estimate)})}</dd></div>}
      </dl>
    </>}
  </>;
}

function Roadmap({rows, forecast, showProject}: {rows: Row[]; forecast: boolean; showProject: boolean}) {
  const {t, number} = useText();
  const calendar = useCalendar();
  return <ul className="dashboard-versions">
    {rows.map((row, index) => {
      const release = textOf(row.releaseDate);
      const projectId = textOf(row.projectId);
      const id = textOf(row.id);
      const progress = (['todo','inProgress','done'] as const).map(key => countOf(row[key]));
      return <li key={id ?? index}>
        <div className="dashboard-sprint-head">
          {id && projectId ? <Link to={projectReleasesPath(projectId) + '/' + encodeURIComponent(id)}>{textOf(row.name)}</Link> : <strong>{textOf(row.name)}</strong>}
          {release && <time dateTime={release}>{calendar.day(release)}</time>}
        </div>
        {showProject && textOf(row.projectKey) && <small className="muted">{textOf(row.projectKey)}</small>}
        <div className="dashboard-progress" aria-hidden="true">
          {progress.map((value, step) => <i key={step} style={{flexGrow: value, backgroundColor: `var(--dashboard-series-${[3,2,1][step]})`}} />)}
        </div>
        <p className="muted">{t('dashboard.versionProgress', {done: number(progress[2]!), total: number(progress.reduce((sum, value) => sum + value, 0))})}</p>
        {forecast && <dl className="dashboard-stat-pairs">
          {countOf(row.totalEstimate) > 0 && <div><dt>{t('dashboard.completedEstimate')}</dt>
            <dd>{t('dashboard.amountFraction', {done: number(countOf(row.completedEstimate)), total: number(countOf(row.totalEstimate))})}</dd></div>}
          {(['projectedDate','optimisticDate','pessimisticDate'] as const).map(field => {
            const date = textOf(row[field]);
            return <div key={field}><dt>{t(`dashboard.${field}`)}</dt>
              <dd>{date ? <time dateTime={date}>{calendar.day(date)}</time> : t('dashboard.noForecast')}</dd></div>;
          })}
        </dl>}
      </li>;
    })}
  </ul>;
}

function Wallboard({widget, rows}: {widget: Extract<DashboardWidget, {kind: 'agileWallboard'}>; rows: Row[]}) {
  const {t, number} = useText();
  const columns = new Map<string, Row[]>();
  for (const row of rows) {
    const key = textOf(row.columnId) ?? '';
    const group = columns.get(key);
    if (group) group.push(row);
    else columns.set(key, [row]);
  }
  return <>
    <div className="dashboard-wallboard" role="region" aria-label={t('dashboard.agileWallboard')}>
      {[...columns.entries()].map(([id, cards]) => <section key={id}>
        <h3><span>{textOf(cards[0]?.column)}</span> <span className="dashboard-wallboard-count">{number(countOf(cards[0]?.count))}</span></h3>
        {cards.flatMap(card => {
          const key = textOf(card.key);
          return key ? [<Link key={key} to={issuePage(key)}><strong className="dashboard-key" dir="ltr">{key}</strong>{textOf(card.title)}</Link>] : [];
        })}
      </section>)}
    </div>
    <p><Link to={workspaceBoardPath(widget.boardId) + (widget.sprintId ? '?' + new URLSearchParams({sprint: widget.sprintId}) : '')}>{t('dashboard.openBoard')}</Link></p>
  </>;
}

function WorkCalendar({rows, widgetPath}: {rows: Row[]; widgetPath: string}) {
  const {t, locale, number, firstDayOfWeek} = useText();
  const {user} = useSession();
  const [offset, setOffset] = useState(0);
  const [selected, select] = useState<string>();
  const entriesId = useId();
  const today = createNumericDateFormat('en', user?.timeZone ?? 'UTC', 'iso').format(new Date());
  const first = new Date(today.slice(0, 7) + '-01');
  first.setUTCMonth(first.getUTCMonth() + offset);
  const path = Math.abs(offset) > 1 ? widgetPath + '?' + new URLSearchParams({month: dateValue(first).slice(0, 7)}) : null;
  const remote = useResource<DashboardWidgetData>(path);
  const month = first.getUTCMonth();
  const before = (first.getUTCDay() + 7 - firstDayOfWeek) % 7;
  const last = new Date(first);
  last.setUTCMonth(month + 1, 0);
  const total = Math.ceil((before + last.getUTCDate()) / 7) * 7;
  const days = Array.from({length: total}, (_, index) => {
    const date = new Date(first);
    date.setUTCDate(index - before + 1);
    return date;
  });
  const title = localizedDateTimeFormat(locale, {timeZone: 'UTC', month: 'long', year: 'numeric'}).format(first);
  const weekday = localizedDateTimeFormat(locale, {timeZone: 'UTC', weekday: 'short'});
  const monthDay = localizedDateTimeFormat(locale, {timeZone: 'UTC', day: 'numeric'});
  const format = localizedDateTimeFormat(locale, {timeZone: 'UTC', dateStyle: 'full'});
  const items = new Map<string, Row[]>();
  for (const row of path ? remote.data?.rows ?? [] : rows) {
    const key = textOf(row.day);
    if (!key) continue;
    const list = items.get(key);
    if (list) list.push(row);
    else items.set(key, [row]);
  }
  const active = selected ? items.get(selected) : undefined;
  function goToMonth(next: number) {
    select(undefined);
    setOffset(next);
  }
  return <>
    <div className="dashboard-calendar-nav">
      <button className="icon-btn dashboard-calendar-prev" type="button" aria-label={t('workspace.previousMonth')}
        disabled={first.getUTCFullYear() === 1 && month === 0} onClick={() => goToMonth(offset - 1)}><Icon name="chevron" /></button>
      <strong aria-live="polite">{title}</strong>
      <button className="icon-btn" type="button" aria-label={t('workspace.nextMonth')}
        disabled={first.getUTCFullYear() === 9999 && month === 11} onClick={() => goToMonth(offset + 1)}><Icon name="chevron" /></button>
    </div>
    {path && !remote.data && !remote.error && <Loading />}
    {remote.error && <div className="dashboard-calendar-feedback">
      <Notice error={remote.error} />
      <button className="btn" type="button" onClick={remote.refresh}>{t('workspace.retry')}</button>
    </div>}
    <table className="dashboard-calendar" aria-label={title}>
      <thead><tr>{days.slice(0, 7).map(date => <th scope="col" key={date.getUTCDay()}>{weekday.format(date)}</th>)}</tr></thead>
      <tbody>{Array.from({length: total / 7}, (_, week) => <tr key={week}>
        {days.slice(week * 7, week * 7 + 7).map(date => {
          const stamp = dateValue(date);
          const entries = date.getUTCMonth() === month ? items.get(stamp) : undefined;
          return <td key={stamp} data-outside={date.getUTCMonth() !== month} data-today={stamp === today}>
            <time dateTime={stamp} aria-label={format.format(date)}>{monthDay.format(date)}</time>
            {entries && <button type="button" className="dashboard-calendar-day-count"
              aria-label={t('dashboard.calendarEntries', {count: number(entries.length), date: format.format(date)})}
              aria-expanded={selected === stamp} aria-controls={entriesId}
              onClick={() => select(selected === stamp ? undefined : stamp)}>{number(entries.length)}</button>}
          </td>;
        })}
      </tr>)}</tbody>
    </table>
    <div className="dashboard-calendar-detail" id={entriesId} hidden={!active}>
      {selected && active && <>
        <strong><time dateTime={selected}>{format.format(new Date(selected))}</time></strong>
        <DashboardLinks>{active.map((entry, index) => {
          const key = textOf(entry.key);
          const id = textOf(entry.id), projectId = textOf(entry.projectId), name = textOf(entry.title);
          return <li key={id ?? index}>
            {key ? <Link to={issuePage(key)}><bdi dir="ltr">{key}</bdi> {name}</Link>
              : projectId && id ? <Link to={projectReleasesPath(projectId) + '/' + encodeURIComponent(id)}>{name}</Link> : name}
          </li>;
        })}</DashboardLinks>
      </>}
    </div>
    {offset !== 0 && <button type="button" className="btn dashboard-calendar-today" onClick={() => goToMonth(0)}>{t('dashboard.thisMonth')}</button>}
    {remote.data?.truncated && <p className="dashboard-truncated">{t('dashboard.truncated')}</p>}
  </>;
}

function safeQuickLink(value: string) {
  const href = safeHref(value);
  return href && /^(\/|https?:\/\/)/i.test(href) ? href : null;
}

const countMessages = {
  failed: 'dashboard.uncounted', invalid: 'dashboard.invalidFilterQuery', pending: 'dashboard.counting',
} as const;

export function GadgetData({dashboardId, widget, rows, heading, table, favoriteCounts, retryFavoriteCount}: {
  dashboardId: string; widget: DashboardWidget; rows: Row[]; heading: string; table: boolean;
  favoriteCounts?: DashboardGadgetView['favoriteCounts']; retryFavoriteCount: (filterId: string) => void;
}) {
  const {t, number} = useText();
  const {timestamp} = useCalendar();
  switch (widget.kind) {
    case 'averageAge':
    case 'averageTimeInStatus':
    case 'averageTimesInStatus':
    case 'recentlyCreated':
    case 'resolutionTime':
    case 'timeSince':
    case 'timeToFirstResponse': return <MetricChart widget={widget} rows={rows} heading={heading} table={table} />;
    case 'bubble': return <Bubbles widget={widget} rows={rows} heading={heading} table={table} />;
    case 'introduction': return <p className="dashboard-introduction">{textOf(rows[0]?.text) || widget.text || t('dashboard.welcome')}</p>;
    case 'richText': return widget.document.content.length ? <RichView document={widget.document} /> : <p className="muted">{t('dashboard.noText')}</p>;
    case 'favoriteFilters': return <DashboardLinks>
      {rows.map(row => {
        const id = String(row.id);
        const name = textOf(row.name) ?? '';
        const count = favoriteCounts?.get(id);
        const countText = count === '1000+' ? t('dashboard.cappedCount', {count: number(1000)})
          : typeof count === 'number' ? number(count) : t(countMessages[count ?? 'pending']);
        return <li key={id}>
          <Link to={'/search/filters/' + encodeURIComponent(id)}>{name}</Link>
          {widget.showIssueCount !== false && <div className="dashboard-filter-count">
            <span>{countText}</span>
            {count === 'failed' && <button className="text-btn" type="button" aria-label={t('dashboard.retryFilterCount', {name})}
              onClick={event => {
                event.currentTarget.closest('li')?.querySelector('a')?.focus();
                retryFavoriteCount(id);
              }}>{t('workspace.retry')}</button>}
          </div>}
        </li>;
      })}
    </DashboardLinks>;
    case 'projects': return <DashboardLinks>
      {rows.map(row => <li key={String(row.id)}><div>
        <Link to={projectPath(String(row.id))}>{textOf(row.name)}</Link>
        {textOf(row.description) && <small>{textOf(row.description)}</small>}
      </div><span className="dashboard-key" dir="ltr">{textOf(row.key)}</span></li>)}
    </DashboardLinks>;
    case 'quickLinks': {
      const links = (widget.links ?? []).flatMap(({label, href}) => {
        const safe = safeQuickLink(href);
        return safe ? [{label, href: safe}] : [];
      });
      const shortcuts = links.length ? links : [
        {label:t('dashboard.searchIssues'), href:'/search'},
        {label:t('dashboard.projects'), href:'/projects'},
        {label:t('dashboard.boards'), href:'/boards'},
      ];
      return <DashboardLinks>
        {shortcuts.map(({label, href}, index) => <li key={index}>
          {href.startsWith('/') ? <Link to={href}>{label}</Link> : <a href={href} rel="noopener noreferrer">{label}</a>}
        </li>)}
      </DashboardLinks>;
    }
    case 'daysRemaining':
    case 'sprintHealth': return rows[0] ? <SprintDetails widget={widget} row={rows[0]} /> : null;
    case 'sprintBurndown': {
      const unit = t(widget.unit === 'points' ? 'dashboard.unit.points' : 'dashboard.unit.issues');
      const points = rows.flatMap(row => {
        const at = textOf(row.at);
        return at ? [{day: at, values: [row.remaining, row.ideal].map(value => typeof value === 'number' ? value : null)}] : [];
      });
      return <>
        {textOf(rows[0]?.name) && <p className="dashboard-sprint-head">
          <strong>{textOf(rows[0]?.name)}</strong>
          {textOf(rows[0]?.at) && <time dateTime={textOf(rows[0]?.at)!}>{timestamp(textOf(rows[0]?.at)!)}</time>}
        </p>}
        <SeriesChart points={points} series={[
          {label:t('dashboard.remainingUnit', {unit}),color:2,mark:'step'}, {label:t('dashboard.ideal'),color:1,mark:'dashed'},
        ]}
          heading={heading} table={table} />
      </>;
    }
    case 'roadMap': return <Roadmap rows={rows} forecast={false} showProject={(widget.projectIds?.length ?? 0) > 1} />;
    case 'versionReport': return <Roadmap rows={rows} forecast showProject={false} />;
    case 'agileWallboard': return <Wallboard widget={widget} rows={rows} />;
    case 'calendar': return <WorkCalendar rows={rows} widgetPath={dashboardWidgetPath(dashboardId, widget.id)} />;
    default: return null;
  }
}
