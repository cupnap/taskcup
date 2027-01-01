import { useState } from 'react';
import type { ClusterNodeDiagnostics, ClusterStatus } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Badge, EmptyState } from '../../ui/components';
import { DateValue, StatusBadge, useMeasures } from '../observability/display';
import './style.css';

type Node = ClusterStatus['nodes'][number];

export const nodeStateStyle = {
  ready:'live', degraded:'cluster-warning', draining:'', stopped:'', unreachable:'cluster-danger',
};

export function activeNode(node: Node) {
  return node.state !== 'stopped' && node.state !== 'unreachable';
}

function JobName({name}: {name:string}) {
  const {lookup} = useText();
  return lookup('observability.job.' + name) ?? <code>{name}</code>;
}

function NodeJobs({jobs,leaders,nodeId,initialOpen}: {
  jobs:ClusterNodeDiagnostics['jobs']; leaders:Map<string,string>; nodeId:string; initialOpen:boolean;
}) {
  const {t,number} = useText();
  const [open,setOpen] = useState(initialOpen);
  return <details className="cluster-jobs" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{t('cluster.jobCount',{count:number(jobs.length)})}</summary>
    {open && (jobs.length ? <ul className="cluster-job-list" role="list">{jobs.map(job => {
      const leader = leaders.get(job.name);
      return <li key={job.name}>
        <strong><JobName name={job.name}/></strong>
        <div className="cluster-job-status">
          {leader && <Badge variant={leader===nodeId ? 'live' : ''}
            text={t(leader===nodeId ? 'cluster.leader' : 'cluster.standby')}/>}
          <StatusBadge state={job.state}/>
        </div>
        <dl className="cluster-node-details">
          <div><dt>{t('observability.jobNext')}</dt><dd><DateValue value={job.nextRunAt}/></dd></div>
          <div><dt>{t('observability.jobStarted')}</dt><dd><DateValue value={job.lastStartedAt}/></dd></div>
          <div><dt>{t('observability.jobFinished')}</dt><dd><DateValue value={job.lastFinishedAt}/></dd></div>
        </dl>
      </li>;
    })}</ul> : <p className="muted">{t('observability.emptyJobs')}</p>)}
  </details>;
}

function NodeFacts({data}: {data:ClusterNodeDiagnostics}) {
  const {t,number} = useText();
  const {delay,bytes,elapsed} = useMeasures();
  const waiting = (value:number) => t('cluster.poolWaiting',{count:number(value)});
  const usage = (used:number,capacity:number) => t('observability.poolUse',{used:number(used),capacity:number(capacity)});
  const metrics: [MessageKey,string][] = [
    ['observability.requests',number(data.requests)],
    ['cluster.inFlight',number(data.inFlight)],
    ['observability.serverErrors',number(data.serverErrors)],
    ['cluster.databaseLatency',data.databaseLatencyMs===null ? t('observability.noValue') : delay(data.databaseLatencyMs/1000)],
    ['observability.memory',bytes(data.runtime.rssBytes)],
    ['observability.jsHeap',t('observability.poolUse',{
      used:bytes(data.runtime.heapUsedBytes),capacity:bytes(data.runtime.heapLimitBytes),
    })],
    ['observability.loopDelay',delay(data.runtime.eventLoopDelaySeconds)],
    ['observability.uptime',elapsed(data.runtime.uptimeSeconds)],
    ['observability.cpuUser',elapsed(data.runtime.cpuUserSeconds)],
    ['observability.cpuSystem',elapsed(data.runtime.cpuSystemSeconds)],
  ];
  return <>
    <dl className="cluster-metrics">
      {metrics.map(([label,value])=><div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}
    </dl>
    {data.pools.length ? <div className="cluster-pools">
      <h4>{t('observability.poolTitle')}</h4>
      <ul className="cluster-pool-list" role="list">{data.pools.map(pool => {
        const label = t(`observability.component.${pool.name}`);
        return <li key={pool.name}>
          <div><strong>{label}</strong><span className="muted">{usage(pool.used,pool.capacity)}</span></div>
          <meter value={pool.used} max={Math.max(1,pool.capacity)} aria-label={label}/>
          <small className="muted">{waiting(pool.waiting)}</small>
        </li>;
      })}</ul>
    </div> : null}
  </>;
}

export function NodeCards({nodes,leaders,sampledAt,heading='cluster.nodes',jobsOnly=false,onRemove}: Pick<
  ClusterStatus,'nodes'|'leaders'|'sampledAt'
> & {
  heading?:MessageKey; jobsOnly?:boolean; onRemove?:(id:string)=>void;
}) {
  const {t,date,locale} = useText();
  const relative = new Intl.RelativeTimeFormat(locale,{numeric:'auto'});
  const leading = new Map(leaders.map(({name,nodeId})=>[name,nodeId]));
  const sampled = Date.parse(sampledAt);
  return <section className="cluster-nodes" aria-label={t(heading)}>
    {nodes.length ? <>
      <h2>{t(heading)}</h2>
      <ul className="cluster-node-list" role="list">{nodes.map((node,index) => {
        const retired = !activeNode(node);
        const seconds = Math.max(0,Math.floor((sampled-Date.parse(node.lastSeenAt))/1000));
        const lastSeen = seconds < 60 ? relative.format(-seconds,'second') : date(node.lastSeenAt);
        const roles = leaders.filter(leader=>leader.nodeId===node.id);
        return <li className="panel cluster-node" key={node.id}>
          <div className="cluster-node-head">
            <h3 className="cluster-release">{t('cluster.releaseTag',{
              version:node.release==='development' ? t('cluster.development') : node.release,
            })}</h3>
            <Badge variant={nodeStateStyle[node.state]} text={t(`cluster.state.${node.state}`)}/>
          </div>
          <dl className="cluster-node-details">
            <div className="cluster-node-id"><dt>{t('cluster.nodeId')}</dt><dd><code>{node.id}</code></dd></div>
            <div><dt>{t('cluster.heartbeat')}</dt><dd><time dateTime={node.lastSeenAt} title={date(node.lastSeenAt)}>{lastSeen}</time></dd></div>
            {!jobsOnly && <div><dt>{t('cluster.started')}</dt><dd><time dateTime={node.startedAt}>{date(node.startedAt)}</time></dd></div>}
          </dl>
          {!jobsOnly && roles.length > 0 && <div className="cluster-leadership">
            <span className="muted">{t('cluster.leads')}</span>
            <ul role="list">{roles.map(role=><li key={role.name}><JobName name={role.name}/></li>)}</ul>
          </div>}
          {retired && node.diagnostics && <p className="cluster-diagnostics-muted muted">{t('cluster.lastKnown')}</p>}
          {node.diagnostics ? <>
            {!jobsOnly && <NodeFacts data={node.diagnostics}/>}
            <NodeJobs jobs={node.diagnostics.jobs} leaders={leading} nodeId={node.id} initialOpen={jobsOnly && index===0}/>
          </> : <p className="cluster-diagnostics-muted muted">{t('cluster.noDiagnostics')}</p>}
          {retired && onRemove && <div className="cluster-node-actions">
            <button className="btn" type="button" onClick={()=>onRemove(node.id)}>{t('cluster.remove')}</button>
          </div>}
        </li>;
      })}</ul>
    </> : <EmptyState icon="nodes" title={t('cluster.empty')} hint={t('cluster.emptyHint')}/>}
  </section>;
}
