import { useState } from 'react';
import { pluginRuntimeJobSchema, pluginRuntimeMetricsSchema } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { usePages, useResource } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { adminPath, type Installation } from './admin-api';

type Run=ReturnType<typeof pluginRuntimeJobSchema.parse>;
type Metrics=ReturnType<typeof pluginRuntimeMetricsSchema.parse>;
const metricKeys=['done','failed','cancelled','attempts'] as const;

export function RuntimeJournal({plugin,close}:{plugin:Installation;close:()=>void}) {
  const {t,date,number}=useText();
  const [revision,refresh]=useState(0);
  const path=adminPath+'/'+plugin.key+'/runs';
  const runs=usePages<Run>(path,revision);
  const metrics=useResource<Metrics>(path+'/metrics');
  const totals=metrics.data;
  return <IssueDialog title={t('plugins.runtimeLog',{name:plugin.manifest.name})} close={close}>
    <div className="stack plugin-runtime-log">
      <div className="button-row">
        <button className="btn" onClick={()=>{refresh(n=>n+1);metrics.refresh();}} disabled={runs.busy}>{t('plugins.refresh')}</button>
      </div>
      <Notice error={runs.error??metrics.error}/>
      {totals && <section>
        <h3>{t('plugins.metricsPeriod')}</h3>
        <dl className="plugin-run-metrics">{metricKeys.map(key=><div key={key}>
          <dt>{t(`plugins.metrics.${key}`)}</dt>
          <dd>{number(totals[key])}</dd>
        </div>)}</dl>
      </section>}
      {!runs.loaded && !runs.error && <Loading/>}
      {runs.loaded && !runs.items.length && <p className="muted">{t('plugins.noRuns')}</p>}
      <div className="plugin-list">
        {runs.items.map(run=><article className="plugin-log" key={run.id}>
          <div><strong>{t(`plugins.runKind.${run.kind}`)}</strong><code dir="ltr">{run.moduleKey}</code></div>
          <time dateTime={run.createdAt}>{date(run.createdAt)}</time>
          <Badge variant={run.state==='done'?'live':'neutral'} text={t(`plugins.runState.${run.state}`)}/>
          <small className="muted plugin-run-attempts">
            {t('plugins.runAttempts',{count:number(run.attempts)})}
            {run.finishedAt && <span>{t('plugins.runFinished',{date:date(run.finishedAt)})}</span>}
          </small>
          {run.errorCode && <Notice error={run.errorCode}/>}
        </article>)}
      </div>
      {runs.hasMore && <button className="btn more" onClick={runs.more} disabled={runs.busy}>{t('workspace.more')}</button>}
    </div>
  </IssueDialog>;
}
