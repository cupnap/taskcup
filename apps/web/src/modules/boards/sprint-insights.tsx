import { useId, useState } from 'react';
import type { BoardEpic, BurndownReport, Sprint, SprintReport, VelocityReport } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field } from '../../ui/components';
import { boardPath, useBoardEpics, useBoardResource } from './api';
import {useBoardEstimateMode} from './board-estimation';
import './sprint-insights.css';

type SprintChoices = {items: readonly Sprint[]; more?: () => void; busy?: boolean; error?: string};

function commitmentTarget(completed: number[], average: number, wholeIssues: boolean) {
  const deviation = Math.sqrt(completed.reduce((sum, value) => sum + (value - average) ** 2, 0) / completed.length);
  const low = Math.max(0, average - deviation);
  const high = average + deviation;
  return wholeIssues ? [Math.floor(low), Math.ceil(high)] as const : [low, high] as const;
}

function Burndown({report, chart}: {report: BurndownReport; chart: string}) {
  const {t} = useText();
  const points = report.points.filter(({at}) => Number.isFinite(Date.parse(at)));
  if (points.length < 2) return <p>{t('boards.insightsNoChart')}</p>;
  const times = points.map(({at}) => Date.parse(at));
  const start = Math.min(...times), span = Math.max(1, Math.max(...times) - start);
  const max = Math.max(1, ...points.flatMap(({remaining, ideal}) => [remaining ?? 0, ideal ?? 0]));
  function paths(field: 'remaining' | 'ideal') {
    const groups: string[][] = [[]];
    for (const point of points) {
      const value = point[field];
      if (value === null || !Number.isFinite(value)) {if (groups.at(-1)!.length) groups.push([]); continue;}
      const x = 4 + (Date.parse(point.at) - start) / span * 192;
      const y = 76 - Math.max(0, value) / max * 72;
      groups.at(-1)!.push(`${x},${y}`);
    }
    return groups.filter(group => group.length > 1).map(group => group.join(' '));
  }
  const ideal = paths('ideal'), actual = paths('remaining');
  const actualLabel = t(report.estimation ? 'boards.insightsRemaining' : 'boards.insightsRemainingPoints');
  const legend = [actualLabel, t('boards.insightsIdeal')].join(' · ');
  if (!ideal.length && !actual.length) return <p>{t('boards.insightsNoChart')}</p>;
  return <>
    <svg className="sprint-insights-chart" viewBox="0 0 200 80" role="img" aria-label={chart}>
      {ideal.map((path, index) => <polyline key={'ideal-' + index} points={path} className="sprint-insights-ideal" />)}
      {actual.map((path, index) => <polyline key={'actual-' + index} points={path} className="sprint-insights-actual" />)}
    </svg>
    <p className="sprint-insights-legend">{legend}</p>
  </>;
}

export function SprintInsights({boardId, sprint: fixedSprint, choices, revision}: {
  boardId: string; sprint?: Sprint; choices?: SprintChoices; revision: number;
}) {
  const {t, number} = useText();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string>();
  const panelId = useId();
  const sprint = choices?.items.find(({id}) => id === selection) ?? fixedSprint ?? choices?.items[0];
  const planned = sprint?.status === 'planned';
  const path = open && sprint ? boardPath(boardId) + '/reports?' : null;
  const sprintReport = useBoardResource<SprintReport>(path ? path + new URLSearchParams({kind: 'sprint', sprintId: sprint!.id}) : null, revision);
  const velocity = useBoardResource<VelocityReport>(path ? path + new URLSearchParams({kind: 'velocity'}) : null, revision);
  const burndown = useBoardResource<BurndownReport>(path && !planned
    ? path + new URLSearchParams({kind: 'burndown', sprintId: sprint!.id}) : null, revision);
  const epics = useBoardEpics(open && sprint ? boardId : null, revision);
  const error = sprintReport.error ?? velocity.error ?? burndown.error;
  const loading = !error && (!sprintReport.data || !velocity.data || (!planned && !burndown.data));
  const mode = sprintReport.data?.estimation ?? 'storyPoints';
  const metric = useBoardEstimateMode(mode);
  const chart = mode === 'storyPoints' ? t('boards.insightsPointsBurndown') : t('boards.insightsEstimateBurndown', {metric: metric.label});
  const completed = velocity.data?.points.slice(planned ? -5 : 0).map(point => point.completed) ?? [];
  const average = completed.length ? completed.reduce((sum, value) => sum + value, 0) / completed.length : null;
  const totals = sprintReport.data?.totals;
  const workload = totals ? totals.completed + totals.incomplete : 0;
  const target = planned && average !== null ? commitmentTarget(completed, average, mode === 'issueCount') : undefined;
  const recommendation = target && (workload > target[1] ? t('boards.insightsAboveTarget') : workload < target[0] ? t('boards.insightsBelowTarget') : undefined);
  const previousText = average === null ? t('boards.insightsNoHistory') : t('boards.insightsPrevious', {value: metric.format(average)});
  return <section className="sprint-insights">
    <button type="button" className="btn" aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => setOpen(!open)}>{t('boards.insightsShow')}</button>
    {open && <div className="sprint-insights-panel" id={panelId}>
      {choices && (sprint || choices.more) && <div className="sprint-insights-picker">
        {sprint && <Field label={t('boards.sprint')}>
          <select value={sprint.id} onChange={e => setSelection(e.currentTarget.value)}>
            {choices.items.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>}
        {choices.more && <button type="button" className="btn" disabled={choices.busy} onClick={choices.more}>{t('boards.insightsMoreSprints')}</button>}
      </div>}
      {choices?.error && <p role="alert">{t('boards.insightsError')}</p>}
      {!sprint && !choices?.error && (choices?.busy ? <p role="status">{t('boards.insightsLoading')}</p> :
        <p>{choices ? t('boards.insightsNoSprints') : t('boards.insightsSelect')}</p>)}
      {sprint && (error ? <p role="alert">{t('boards.insightsError')}</p> : loading ? <p role="status">{t('boards.insightsLoading')}</p> : <>
        {totals && mode !== 'storyPoints' && <p>{metric.label}</p>}
        {totals && <dl className="sprint-insights-metrics">
          {planned ? <>
            <div><dt>{t('boards.insightsPlanned')}</dt><dd>{metric.format(workload)}</dd></div>
            {target && <div><dt>{t('boards.insightsTarget')}</dt><dd>{target.map(metric.format).join('–')}</dd></div>}
          </> : ([['committed', t('boards.insightsCommitted')], ['completed', t('worklog.completed')], ['incomplete', t('boards.insightsRemaining')], ['removed', t('report.exit.removed')]] as const)
            .map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{metric.format(totals[key])}</dd></div>)}
        </dl>}
        {recommendation && <p>{recommendation}</p>}
        <p>{previousText}</p>
        {burndown.data && <section><h3>{chart}</h3><Burndown report={burndown.data} chart={chart} /></section>}
      </>)}
      {sprint && <section><h3>{t('boards.insightsEpicProgress')}</h3>
        {epics.error ? <p role="alert">{t('boards.insightsEpicError')}</p> : !epics.loaded ? <p role="status">{t('boards.insightsLoading')}</p> :
          epics.items.length ? <ul>{epics.items.map((epic: BoardEpic) => <li key={epic.id}>
            <span>{[epic.key, epic.title].join(' ')}</span><bdi dir="ltr">{[number(epic.done), number(epic.total)].join(' / ')}</bdi>
            <progress value={epic.done} max={Math.max(epic.total, 1)} aria-label={epic.title} />
          </li>)}</ul> : <p>{t('boards.insightsNoEpics')}</p>}
        {epics.hasMore && <button type="button" className="btn" disabled={epics.busy} onClick={epics.more}>{t('workspace.more')}</button>}
      </section>}
    </div>}
  </section>;
}
