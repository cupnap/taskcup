import {useId, useState, type ReactNode} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {idSchema, type WorklogReport, type WorklogSettings} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice} from '../../ui/components';
import {useIssueMembers, issuePage, projectPath} from '../issues/api';
import {VersionPicker} from '../releases/VersionPicker';
import {boardPath} from '../boards/api';
import type {ReportPanelProps} from '../report/extensions';
import {TimeBar} from './IssueTimeTracking';
import {useWorklogDuration, useWorklogSettings} from './presentation';
import {PageControls, useTimePage} from './worklog-pages';
import {AnalyticsExport} from '../export/AnalyticsExport';

type Kind = WorklogReport['kind'];

export function TimeTrackingReportPage(props: ReportPanelProps) {
  return <WorklogReportPage {...props} kind="timeTracking" />;
}
export function UserWorkloadPage(props: ReportPanelProps) {
  return <WorklogReportPage {...props} kind="userWorkload" />;
}
export function VersionWorkloadPage(props: ReportPanelProps) {
  return <WorklogReportPage {...props} kind="versionWorkload" />;
}

function WorklogReportPage({project, boardId, revision, kind}: ReportPanelProps & {kind: Kind}) {
  const {t} = useText();
  const {user} = useSession();
  const [params, setParams] = useSearchParams();
  const version = idSchema.safeParse(params.get('versionId'));
  const selectedUser = idSchema.safeParse(params.get('userId'));
  const userId = selectedUser.success ? selectedUser.data : user?.id;
  const versionId = version.success ? version.data : undefined;
  const members = useIssueMembers(kind === 'userWorkload' ? project.id : undefined);
  const settings = useWorklogSettings();
  const query = new URLSearchParams({kind});
  for (const quickFilter of params.getAll('quickFilterId')) query.append('quickFilterId', quickFilter);
  const epicId = params.get('epicId');
  if (epicId) query.set('epicId', epicId);
  const filters = kind !== 'userWorkload' && versionId ? ['subtasks'] : [];
  if (kind === 'timeTracking') filters.push('sort', 'issues');
  for (const filter of filters) {
    const value = params.get(filter);
    if (value) query.set(filter, value);
  }
  if (kind === 'userWorkload' && userId) query.set('userId', userId);
  if (kind !== 'userWorkload' && versionId) query.set('versionId', versionId);
  const blocked = (kind === 'userWorkload' && !userId) || (kind === 'versionWorkload' && !versionId);
  const result = useTimePage<WorklogReport>(blocked ? null : boardPath(boardId) + '/reports?' + query, revision);
  const [subtasks, setSubtasks] = useState(false);
  function choose(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }

  return <section className="worklog-report stack">
    <h2>{t(`worklog.${kind}`)}</h2>
    <div className="worklog-report-picker">
      {kind === 'userWorkload'
        ? <>
          <Field label={t('worklog.user')}>
            <select value={userId ?? ''} onChange={event => choose('userId', event.target.value)}>
              {user && !members.items.some(({userId}) => userId === user.id) && <option value={user.id}>{user.name}</option>}
              {userId && userId !== user?.id && !members.items.some(({userId}) => userId === userId) &&
                <option value={userId}>{t('worklog.selectUser')}</option>}
              {members.items.map(member => <option key={member.userId} value={member.userId}>{member.name}</option>)}
            </select>
          </Field>
          {members.hasMore && <button type="button" className="btn" onClick={members.more} disabled={members.busy}>
            {t('workspace.more')}
          </button>}
        </>
        : <VersionPicker projectId={project.id} label={t('worklog.version')} value={versionId ? [versionId] : []}
          onChange={ids => choose('versionId', ids[0] ?? '')} />}
      {kind === 'timeTracking' && <>
        <Field label={t('worklog.issueScope')}>
          <select value={params.get('issues') ?? ''} onChange={event => choose('issues', event.target.value)}>
            <option value="">{t('worklog.allIssues')}</option>
            <option value="incomplete">{t('worklog.incompleteIssues')}</option>
          </select>
        </Field>
        <Field label={t('worklog.sort')}>
          <select value={params.get('sort') ?? ''} onChange={event => choose('sort', event.target.value)}>
            <option value="">{t('worklog.sortByKey')}</option>
            <option value="leastComplete">{t('worklog.sortByLeastComplete')}</option>
            <option value="mostComplete">{t('worklog.sortByMostComplete')}</option>
          </select>
        </Field>
      </>}
      {kind !== 'userWorkload' && versionId && <Field label={t('worklog.subtaskScope')}>
        <select value={params.get('subtasks') ?? ''} onChange={event => choose('subtasks', event.target.value)}>
          <option value="">{t('worklog.allSubtasks')}</option>
          <option value="sameVersion">{t('worklog.sameVersion')}</option>
          <option value="sameOrUnversioned">{t('worklog.sameOrUnversioned')}</option>
        </select>
      </Field>}
      {kind === 'timeTracking' && <label className="worklog-checkbox">
        <input type="checkbox" checked={subtasks} onChange={event => setSubtasks(event.target.checked)} />{t('worklog.withSubtasks')}
      </label>}
      {result.data && !result.error && <AnalyticsExport path={boardPath(boardId) + '/reports/export'} query={query} />}
    </div>
    <Notice error={result.error ?? members.error ?? settings.error} />
    {!blocked && !result.data && !result.error && <Loading />}
    {blocked && <p className="muted">{t(kind === 'versionWorkload' ? 'worklog.selectVersion' : 'worklog.selectUser')}</p>}
    {result.data && <WorklogReportData report={result.data} settings={settings.data} subtasks={subtasks} />}
    <PageControls {...result} />
  </section>;
}

function WorklogReportData({report, settings, subtasks}: {report: WorklogReport; settings?: WorklogSettings; subtasks: boolean}) {
  const {t, number} = useText();
  const duration = useWorklogDuration(settings);
  const headline = report.totals;
  const difference = (seconds: number | null) => {
    if (seconds === null) return duration(null);
    return (seconds < 0 ? '−' : seconds > 0 ? '+' : '') + duration(Math.abs(seconds));
  };
  const remaining = {key: 'worklog.remainingEstimate', value: duration(headline.remainingEstimate)} as const;
  const count = {key: 'worklog.count', value: number(headline.count)} as const;
  let fields: {key: MessageKey; value: string}[];
  if (report.kind === 'timeTracking') {
    fields = [
      {key: 'worklog.originalEstimate', value: duration(report.totals.originalEstimate)}, remaining,
      {key: 'worklog.timeSpent', value: duration(report.totals.timeSpent)},
      {key: 'worklog.accuracy', value: difference(report.totals.accuracy)},
      {key: 'worklog.completed', value: t('worklog.completedCount', {completed: number(report.totals.done), count: number(headline.count)})},
    ];
  } else fields = [remaining, count];

  return <>
    <dl className="worklog-report-summary">
      {fields.map(field => <div className="panel" key={field.key}><dt>{t(field.key)}</dt><dd>{field.value}</dd></div>)}
    </dl>
    {report.kind === 'timeTracking' && headline.count > 0 &&
      <TimeBar original={report.totals.originalEstimate} remaining={report.totals.remainingEstimate} spent={report.totals.timeSpent} settings={settings} />}
    {!report.items.length ? <p className="muted">{t('worklog.noReport')}</p> : <>
      {report.kind === 'timeTracking' && <ReportTable label={t('worklog.timeTracking')}
        columns={['worklog.issue', 'worklog.originalEstimate', 'worklog.remainingEstimate', 'worklog.timeSpent', 'worklog.accuracy']}
        rows={report.items.map(item => ({
          id: item.id,
          title: <IssueLink item={item} done={item.done} />,
          values: [
            duration(subtasks ? item.aggregateOriginalEstimate : item.originalEstimate),
            duration(subtasks ? item.aggregateRemainingEstimate : item.remainingEstimate),
            duration(subtasks ? item.aggregateTimeSpent : item.timeSpent),
            difference(subtasks ? item.aggregateAccuracy : item.accuracy),
          ],
        }))} />}
      {report.kind === 'userWorkload' && <ReportTable label={t('worklog.userWorkload')}
        columns={['worklog.project', 'worklog.count', 'worklog.remainingEstimate']}
        rows={report.items.map(item => ({
          id: item.id, title: <Link to={projectPath(item.id)}>{item.name}</Link>,
          values: [number(item.count), duration(item.remainingEstimate)],
        }))} />}
      {report.kind === 'versionWorkload' && <>
        <ReportTable label={t('worklog.userBreakdown')} columns={['worklog.user', 'worklog.count', 'worklog.remainingEstimate']}
          rows={report.assignees.map(item => ({
            id: item.assignee?.id ?? 'unassigned', title: item.assignee?.name ?? t('worklog.unassigned'),
            values: [number(item.count), duration(item.remainingEstimate)],
          }))} />
        <ReportTable label={t('worklog.versionWorkload')} columns={['worklog.issue', 'worklog.user', 'worklog.remainingEstimate']}
          rows={report.items.map(item => ({
            id: item.id, title: <IssueLink item={item} />,
            values: [item.assignee?.name ?? t('worklog.unassigned'), duration(item.remainingEstimate)],
          }))} textColumn={1} />
      </>}
    </>}
  </>;
}

function IssueLink({item, done}: {item: {key: string; title: string}; done?: boolean}) {
  const {t} = useText();
  return <Link className="worklog-issue-ref" to={issuePage(item.key)}>
    <code>{item.key}</code><span>{item.title}</span>{done && <span className="worklog-done">{t('worklog.done')}</span>}
  </Link>;
}

function ReportTable({label, columns, rows, textColumn}: {
  label: string; columns: readonly MessageKey[]; rows: {id: string; title: ReactNode; values: string[]}[]; textColumn?: number;
}) {
  const {t} = useText();
  const hint = useId();
  const wide = columns.length > 3;
  return <>
    {wide && <p id={hint} className="worklog-sheet-hint">{t('worklog.reportHint')}</p>}
    <div className="worklog-table-scroll" role="region" aria-label={label} aria-describedby={wide ? hint : undefined} tabIndex={0}>
      <table className="worklog-table" aria-label={label} data-wide={wide || undefined}>
        <thead><tr>{columns.map((column, i) => <th key={column} scope="col" data-number={i > 0 && i !== textColumn || undefined}>
          {t(column)}
        </th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <th scope="row">{row.title}</th>
          {row.values.map((value, i) => <td key={columns[i + 1]} data-number={i + 1 !== textColumn || undefined}>{value}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}
