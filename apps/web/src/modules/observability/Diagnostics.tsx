import { useRef, useState } from 'react';
import {
  observabilityCpuRequestSchema, observabilityLogLevelSchema,
  type ObservabilityAlert, type ObservabilityClusterHealth, type ObservabilityCpuProfile,
  type ObservabilityLogAnalysis, type ObservabilityLogLevel, type ObservabilityProfile,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { EmptyState, Field, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { NodeCards } from '../cluster/NodeCards';
import { adminPath, DateValue, pollHealth, ReadContent, Refreshed, RuntimeFacts, StatusBadge, useMeasures } from './display';

const alertStates = ['open','acknowledged','resolved'] as const;
export function Alerts() {
  const {t} = useText();
  const {user} = useSession();
  const [filter,setFilter] = useState('');
  const [version,refresh] = useState(0);
  const path = adminPath + '/alerts';
  const task = useTask();
  const list = usePages<ObservabilityAlert>(path + (filter ? '?' + new URLSearchParams({state:filter}) : ''),version);
  const toolbar = useRef<HTMLDivElement>(null);
  return <>
    <div className="obs-filter" ref={toolbar} tabIndex={-1}>
      <Field label={t('observability.alertFilter')}>
        <select value={filter} onChange={event=>setFilter(event.currentTarget.value)}>
          <option value="">{t('observability.allStates')}</option>
          {alertStates.map(state=><option key={state} value={state}>{t(`observability.state.${state}`)}</option>)}
        </select>
      </Field>
      <Refreshed onRefresh={()=>refresh(v=>v+1)}/>
    </div>
    <Notice {...task}/>
    <ReadContent error={list.error} ready={list.loaded}>
      {list.items.length === 0 ? <EmptyState icon="bell" title={t(filter ? 'observability.noMatchingAlerts' : 'observability.noAlerts')}
        hint={t(filter ? 'observability.noMatchingAlertsHelp' : 'observability.noAlertsHelp')}/>
        : <div className="table-panel obs-table"><table aria-label={t('observability.alertsTitle')}>
          <thead><tr><th scope="col">{t('observability.category')}</th><th scope="col">{t('observability.severity')}</th>
            <th scope="col">{t('observability.status')}</th><th scope="col">{t('observability.opened')}</th>
            <th scope="col">{t('observability.resolved')}</th><th scope="col">{t('observability.options')}</th></tr></thead>
          <tbody>{list.items.map(item => {
            const state = item.resolvedAt ? 'resolved' : item.acknowledgedAt ? 'acknowledged' : 'open';
            return <tr key={item.id}>
              <th scope="row">{t(`observability.check.${item.check}`)}</th>
              <td data-label={t('observability.severity')}><StatusBadge state={item.severity}/></td>
              <td data-label={t('observability.status')}><StatusBadge state={state}/></td>
              <td data-label={t('observability.opened')}><DateValue value={item.openedAt}/></td>
              <td data-label={t('observability.resolved')}><DateValue value={item.resolvedAt}/></td>
              <td className="obs-actions">{state === 'open' && user?.actions?.includes('observability.manage') &&
                <button className="btn" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
                  await command(path + '/' + item.id + '/acknowledge');
                  toolbar.current?.focus();
                  refresh(v=>v+1);
                },'observability.acknowledgedSuccess')}>{t('observability.acknowledge')}</button>}</td>
            </tr>;
          })}</tbody>
        </table></div>}
      {list.hasMore && <button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </ReadContent>
  </>;
}

export function Jobs() {
  const {data,error,refresh} = useResource<ObservabilityClusterHealth>(adminPath,pollHealth);
  return <>
    <div className="obs-tools"><Refreshed value={data?.sampledAt} onRefresh={refresh}/></div>
    <ReadContent ready={!!data} error={error}>
      {data && <NodeCards heading="cluster.jobs" jobsOnly nodes={data.nodes ?? []} leaders={data.leaders ?? []} sampledAt={data.sampledAt}/>}
    </ReadContent>
  </>;
}

function LogEditor({setting,editable,onSave}: {setting:ObservabilityLogLevel;editable:boolean;onSave:()=>void}) {
  const {t} = useText();
  const [draft,setDraft] = useState({original:setting.level,value:setting.level});
  if (draft.original !== setting.level) setDraft({original:setting.level,value:setting.level});
  const task = useTask();
  const name = t(`observability.log.${setting.component}`);
  return <li>
    <form onSubmit={event=>{
      event.preventDefault();
      if (task.busy || draft.value === setting.level) return;
      void task.run(async()=>{
        const next = await send<ObservabilityLogLevel>(adminPath + '/logging','PATCH',observabilityLogLevelSchema,{
          component:setting.component,level:draft.value,
        });
        setDraft({original:setting.level,value:next.level});
        onSave();
      },'observability.updated');
    }}>
      <strong>{name}</strong>
      {editable ? <>
        <select aria-label={name} value={draft.value} disabled={task.busy}
          onChange={event=>setDraft({...draft,value:observabilityLogLevelSchema.shape.level.parse(event.currentTarget.value)})}>
          {observabilityLogLevelSchema.shape.level.options.map(level=><option value={level} key={level}>{t(`observability.level.${level}`)}</option>)}
        </select>
        <button className="btn" type="submit" aria-disabled={task.busy || draft.value === setting.level}
          aria-label={t('observability.saveLevel',{name})}>{t('observability.save')}</button>
      </> : <span>{t(`observability.level.${setting.level}`)}</span>}
    </form>
    <Notice {...task}/>
  </li>;
}

function LogSummary() {
  const {t,number} = useText();
  const [filter,setFilter] = useState('');
  const {data,error,refresh} = useResource<ObservabilityLogAnalysis>(adminPath + '/logs' +
    (filter ? '?' + new URLSearchParams({component:filter}) : ''));
  return <section className="obs-section" aria-labelledby="obs-log-summary">
    <h2 id="obs-log-summary">{t('observability.logScan')}</h2>
    <div className="obs-filter">
      <Field label={t('observability.category')}><select value={filter} onChange={event=>setFilter(event.currentTarget.value)}>
          <option value="">{t('observability.allComponents')}</option>
          {observabilityLogLevelSchema.shape.component.options.map(component=>
            <option value={component} key={component}>{t(`observability.log.${component}`)}</option>)}
        </select></Field>
      <Refreshed onRefresh={refresh}/>
    </div>
    <ReadContent ready={!!data} error={error}>
      {data?.patterns.length ? <div className="table-panel obs-table"><table aria-label={t('observability.logScan')}>
        <thead><tr><th scope="col">{t('observability.logCategory')}</th><th scope="col">{t('observability.category')}</th>
          <th scope="col">{t('observability.occurrences')}</th><th scope="col">{t('observability.lastOccurrence')}</th></tr></thead>
        <tbody>{data.patterns.map(entry=><tr key={entry.component + ':' + entry.pattern}>
          <th scope="row">{t(`observability.pattern.${entry.pattern}`)}</th>
          <td data-label={t('observability.category')}>{t(`observability.log.${entry.component}`)}</td>
          <td data-label={t('observability.occurrences')}>{number(entry.count)}</td>
          <td data-label={t('observability.lastOccurrence')}><DateValue value={entry.lastSeenAt}/></td>
        </tr>)}</tbody>
      </table></div> : <p className="obs-empty-inline muted">{t('observability.emptyLogScan')}</p>}
    </ReadContent>
  </section>;
}

export function Logging() {
  const {t} = useText();
  const {user} = useSession();
  const {data,error,refresh} = useResource<ObservabilityLogLevel[]>(adminPath + '/logging');
  const editable = user?.actions?.includes('observability.manage') ?? false;
  return <>
    <section className="panel obs-levels" aria-labelledby="obs-log-levels">
      <h2 id="obs-log-levels">{t('observability.logLevels')}</h2>
      <p className="muted">{t('observability.levelsHelp')}</p>
      <ReadContent ready={!!data} error={error}>
        <ul>{data?.map(setting=><LogEditor key={setting.component} setting={setting} editable={editable} onSave={refresh}/>)}</ul>
      </ReadContent>
    </section>
    {user?.actions?.includes('observability.support') && <LogSummary/>}
  </>;
}

function CpuCapture() {
  const {t,number} = useText();
  const {delay} = useMeasures();
  const [result,setResult] = useState<ObservabilityCpuProfile>();
  const task = useTask();
  return <section className="panel" aria-labelledby="obs-cpu">
    <h2 id="obs-cpu">{t('observability.cpuProfile')}</h2>
    <p className="muted">{t('observability.cpuHelp')}</p>
    <button type="button" className="btn obs-panel-button" disabled={task.busy} onClick={()=>void task.run(async()=>{
      setResult(await send<ObservabilityCpuProfile>(adminPath + '/profile/cpu','POST',observabilityCpuRequestSchema,{}));
    })}>{t('observability.startCpu')}</button>
    <Notice error={task.error}/>
    {result && <div className="obs-cpu-result" role="status">
      <p className="muted">{t('observability.captureSummary',{duration:delay(result.durationMs/1000),samples:number(result.samples)})}</p>
      <ul className="obs-checklist">{result.groups.map(({name,samples})=><li key={name}>
        <span>{t(`observability.cpu.${name}`)}</span><strong>{number(samples)}</strong>
      </li>)}</ul>
    </div>}
  </section>;
}

export function Profile() {
  const {t,number,lookup} = useText();
  const {user} = useSession();
  const canSupport = user?.actions?.includes('observability.support');
  const {data,error,refresh} = useResource<ObservabilityProfile>(canSupport ? adminPath + '/profile' : null);
  const {elapsed} = useMeasures();
  if (!canSupport) return <Notice error="FORBIDDEN"/>;
  return <>
    <div className="obs-tools">
      <a className="btn primary" download href={'/api' + adminPath + '/support'}><Icon name="archive"/>{t('observability.downloadSupport')}</a>
      <Refreshed onRefresh={refresh}/>
    </div>
    <p className="obs-profile-intro muted">{t('observability.supportHelp')}</p>
    <ReadContent ready={!!data} error={error}>
      {data && <>
        <div className="obs-profile-grid">
          <section className="panel" aria-labelledby="obs-profile-runtime">
            <h2 id="obs-profile-runtime">{t('observability.runtimeTitle')}</h2>
            <RuntimeFacts runtime={data.runtime}/>
          </section>
          <section className="panel" aria-labelledby="obs-runtime-resources">
            <h2 id="obs-runtime-resources">{t('observability.resourceHandles')}</h2>
            {data.resources.length ? <ul className="obs-checklist">{data.resources.map(resource=><li key={resource.name}>
              <span>{lookup('observability.resource.' + resource.name) ?? t('observability.otherResource')}</span>
              <strong>{number(resource.count)}</strong>
            </li>)}</ul> : <p className="muted">{t('observability.resourcesEmpty')}</p>}
          </section>
        </div>
        <div className="obs-section"><CpuCapture/></div>
        <section className="obs-section" aria-labelledby="obs-http-profile">
          <h2 id="obs-http-profile">{t('observability.httpProfile')}</h2>
          {data.http.length ? <div className="table-panel obs-table"><table aria-label={t('observability.httpProfile')}>
            <thead><tr><th scope="col">{t('observability.route')}</th><th scope="col">{t('observability.method')}</th>
              <th scope="col">{t('observability.requests')}</th><th scope="col">{t('observability.serverErrors')}</th>
              <th scope="col">{t('observability.totalTime')}</th></tr></thead>
            <tbody>{data.http.map(row=><tr key={row.method + ' ' + row.route}>
              <th scope="row"><code dir={row.route === 'unmatched route' ? undefined : 'ltr'}>{row.route === 'unmatched route' ? t('observability.unmatched') : row.route}</code></th>
              <td data-label={t('observability.method')}><code dir="ltr">{row.method}</code></td>
              <td data-label={t('observability.requests')}>{number(row.count)}</td>
              <td data-label={t('observability.serverErrors')}>{number(row.errors)}</td>
              <td data-label={t('observability.totalTime')}>{elapsed(row.totalSeconds)}</td>
            </tr>)}</tbody>
          </table></div> : <p className="obs-empty-inline muted">{t('observability.noHttp')}</p>}
        </section>
      </>}
    </ReadContent>
  </>;
}
