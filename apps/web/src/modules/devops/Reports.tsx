import {
  devopsEnvironmentTypeSchema, type DevopsCycleIssue, type DevopsDeploymentIssue, type DevopsDeploymentReportItem,
  type DevopsReports, type Project,
} from '@taskcup/shared';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';
import { useBoardResource } from '../boards/api';
import { issuePage } from '../issues/api';
import { More } from '../issues/common';
import { reportDateFormat } from '../report/dates';
import { Chart, type ChartSeries } from '../report/Chart';
import { useDevopsRevision } from './Records';

type Mode = 'cycle'|'frequency';
const range = devopsEnvironmentTypeSchema.options;

function useDuration() {
  const {t,number} = useText();
  return (seconds:number|null) => {
    if (seconds===null) return t('devops.noMeasure');
    const minutes = Math.floor(seconds/60);
    if (minutes===0) return t('devops.shortDuration');
    const parts = [[Math.floor(minutes/1440),'days'],[Math.floor(minutes/60)%24,'hours'],[minutes%60,'minutes']] as const;
    return parts.filter(([amount])=>amount>0).map(([amount,label])=>t(`devops.${label}`,{value:number(amount)})).join(' ');
  };
}

function CycleRows({path,version}: {path:string;version:number}) {
  const {t,date} = useText();
  const duration = useDuration();
  const data = usePages<DevopsCycleIssue>(path,version);
  return <section className="devops-report-breakdown">
    <h2>{t('devops.cycleBreakdown')}</h2>
    <Notice error={data.error}/>
    {!data.loaded && !data.error && <Loading/>}
    {data.loaded && !data.items.length && !data.error && <p className="muted">{t('devops.noBreakdown')}</p>}
    {!!data.items.length && <div className="devops-table">
      <table aria-label={t('devops.cycleBreakdown')}>
        <thead><tr>
          <th scope="col">{t('devops.issueCount')}</th><th scope="col">{t('devops.firstCommit')}</th>
          <th scope="col">{t('devops.deployedAt')}</th><th scope="col">{t('devops.cycleTime')}</th>
        </tr></thead>
        <tbody>{data.items.map(item=><tr key={item.id}>
          <td><Link to={issuePage(item.key)}>{item.key}</Link>{' '}{item.title}</td>
          <td><time dateTime={item.firstCommitAt}>{date(item.firstCommitAt)}</time></td>
          <td><time dateTime={item.deployedAt}>{date(item.deployedAt)}</time></td>
          <td>{duration(item.cycleSeconds)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {data.hasMore && <More busy={data.busy} more={data.more}/>}
  </section>;
}

function DeploymentIssues({path,version}: {path:string;version:number}) {
  const {t} = useText();
  const data = usePages<DevopsDeploymentIssue>(path,version);
  return <>
    <Notice error={data.error}/>
    {!data.loaded && !data.error && <Loading/>}
    {data.loaded && !data.items.length && !data.error && <p className="muted">{t('devops.noBreakdown')}</p>}
    <ul className="devops-report-issues">
      {data.items.map(item=><li key={item.id}><Link to={issuePage(item.key)}>{item.key}</Link>{' '}{item.title}</li>)}
    </ul>
    {data.hasMore && <More busy={data.busy} more={data.more}/>}
  </>;
}

function DeploymentEntries({path,endpoint,version}: {path:string;endpoint:string;version:number}) {
  const {t,date,number} = useText();
  const data = usePages<DevopsDeploymentReportItem>(path,version);
  const [expanded,setExpanded] = useState<string>();
  return <>
    <Notice error={data.error}/>
    {!data.loaded && !data.error && <Loading/>}
    {data.loaded && !data.items.length && !data.error && <p className="muted">{t('devops.noBreakdown')}</p>}
    {!!data.items.length && <ul className="devops-records devops-project-records" aria-label={t('devops.deploymentBreakdown')}>
      {data.items.map(item=><li key={item.id} className="devops-record">
        <div className="devops-record-main">
          <div className="devops-record-title">
            {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{item.displayName}</a> : <strong>{item.displayName}</strong>}
          </div>
          <div className="devops-record-meta">
            <span>{t(`devops.provider.${item.provider}`)}</span><span>{item.pipelineId}</span>
            <span>{t('devops.environmentName',{name:item.environment.name,type:t(`devops.environment.${item.environment.type}`)})}</span>
            <time dateTime={item.lastUpdated}>{date(item.lastUpdated)}</time>
          </div>
          <button className="text-btn devops-expand" type="button" aria-expanded={expanded===item.id}
            onClick={() => setExpanded(current => current===item.id ? undefined : item.id)}>
            {t('devops.linkedIssues',{count:number(item.issueCount)})}
          </button>
          {expanded===item.id && <DeploymentIssues path={endpoint+'/deployments/'+item.id+'/issues'} version={version}/>}
        </div>
      </li>)}
    </ul>}
    {data.hasMore && <More busy={data.busy} more={data.more}/>}
  </>;
}

function DeploymentRows({endpoint,week,version}: {endpoint:string;week:string;version:number}) {
  const {t} = useText();
  const [environment,setEnvironment] = useState('');
  const query = new URLSearchParams({week});
  if (environment) query.set('environment',environment);
  return <section className="devops-report-breakdown">
    <h2>{t('devops.deploymentBreakdown')}</h2>
    <Field label={t('devops.environments')}>
      <select value={environment} onChange={event => setEnvironment(event.target.value)}>
        <option value="">{t('devops.allEnvironments')}</option>
        {range.map(value => <option key={value} value={value}>{t(`devops.environment.${value}`)}</option>)}
      </select>
    </Field>
    <DeploymentEntries key={query.toString()} endpoint={endpoint} path={endpoint+'/deployments?'+query} version={version}/>
  </section>;
}

function DevopsReport({project,revision,mode}: {project:Project;revision:number;mode:Mode}) {
  const {t,locale,number,regionalFormats} = useText();
  const dates = reportDateFormat(locale, 'UTC', regionalFormats);
  const duration = useDuration();
  const {version} = useDevopsRevision(project.id,undefined,mode==='cycle');
  const requestVersion = version+revision;
  const endpoint = '/projects/'+project.id+'/devops/reports';
  const report = useBoardResource<DevopsReports>(endpoint,requestVersion);
  const [week,chooseWeek] = useState<string>();
  const recent = report.data?.weeks.at(-1);
  const selected = report.data?.weeks.find(entry=>entry.startDate===week) ?? recent;
  const baseline = mode==='cycle' ? report.data?.previousMedianCycleSeconds : report.data?.previousMeanDeployments;
  const periodCount = mode==='cycle' ? recent?.medianCycleSeconds : recent?.deployments;
  const measure = (value:number|null|undefined) => mode==='cycle' ? duration(value ?? null) :
    value==null ? t('devops.noMeasure') : number(Math.round(value*100)/100);
  const heading = mode==='cycle' ? t('devops.cycleTime') : t('devops.deploymentFrequency');
  const environments = range.filter(type=>report.data?.weeks.some(row=>row.deploymentsByEnvironment[type]>0));
  const chartSeries:ChartSeries[] = mode==='cycle' ? [{label:t('devops.medianCycle'),mark:'line'}] :
    environments.map(type=>({label:t(`devops.environment.${type}`),mark:'bar'}));
  const chartRows = report.data?.weeks.map((row,position)=>({position,label:dates.shortDay(row.startDate),
    values:mode==='cycle' ? [row.medianCycleSeconds===null ? null : row.medianCycleSeconds/3600] :
      environments.map(type=>row.deploymentsByEnvironment[type]),
  })) ?? [];
  return <section className="devops-report">
    <h1>{heading}</h1>
    <p className="muted">{t(mode==='cycle'?'devops.cycleHint':'devops.frequencyHint')}</p>
    <Notice error={report.error}/>
    {!report.data && !report.error && <Loading/>}
    {report.data && <>
      <dl className="devops-metrics">
        <div className="panel"><dt>{t('devops.recentWeek')}</dt><dd>{measure(periodCount)}</dd></div>
        <div className="panel"><dt>{t('devops.previousWeeks')}</dt><dd>{measure(baseline)}</dd></div>
      </dl>
      {chartRows.some(row=>row.values.some(value=>value!==null)) && <Chart title={heading} x={t('devops.week')}
        y={t(mode==='cycle'?'devops.chartHours':'devops.deployments')} series={chartSeries} rows={chartRows}
        whole={mode==='frequency'}/>}
      <div className="devops-table">
        <table aria-label={heading}>
          <thead><tr>
            <th scope="col">{t('devops.week')}</th>
            <th scope="col">{t(mode==='cycle'?'devops.medianCycle':'devops.environment.production')}</th>
            <th scope="col">{t(mode==='cycle'?'devops.issueCount':'devops.medianBatch')}</th>
            {mode==='frequency' && <th scope="col">{t('devops.otherEnvironments')}</th>}
          </tr></thead>
          <tbody>{report.data.weeks.slice().reverse().map(row => <tr key={row.startDate}>
            <th scope="row"><button className="text-btn" type="button" aria-pressed={selected?.startDate===row.startDate}
              onClick={() => chooseWeek(row.startDate)}>{dates.day(row.startDate)}</button></th>
            <td>{measure(mode==='cycle'?row.medianCycleSeconds:row.deployments)}</td>
            <td>{mode==='cycle' ? number(row.issueCount) : row.medianBatchSize===null ? t('report.noObservation') : number(row.medianBatchSize)}</td>
            {mode==='frequency' && <td>
              {range.filter(type=>type!=='production' && row.deploymentsByEnvironment[type]>0)
                .map(type=>t('devops.environmentCount',{environment:t(`devops.environment.${type}`),count:number(row.deploymentsByEnvironment[type])}))
                .join(' · ') || t('report.noObservation')}
            </td>}
          </tr>)}</tbody>
        </table>
      </div>
    </>}
    {selected && (mode==='cycle'
      ? <CycleRows path={endpoint+'/cycle?week='+selected.startDate} version={requestVersion}/>
      : <DeploymentRows endpoint={endpoint} week={selected.startDate} version={requestVersion}/>)}
  </section>;
}

export function CycleTimeReport(props: {project:Project;revision:number}) {
  return <DevopsReport {...props} mode="cycle"/>;
}
export function DeploymentFrequencyReport(props: {project:Project;revision:number}) {
  return <DevopsReport {...props} mode="frequency"/>;
}
