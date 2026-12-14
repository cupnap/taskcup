import { Link } from 'react-router-dom';
import type { ObservabilityClusterHealth, ObservabilityHealth } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { NodeCards } from '../cluster/NodeCards';
import { adminPath, HealthBanner, pollHealth, ReadContent, Refreshed, StatusBadge, useMeasures } from './display';

const metricsPath = '/metrics';
const nodeChecks = new Set(['databasePool','tqlPool','eventLoop','memory']);

function summary(checks: ObservabilityHealth['checks']): ['good'|'warning'|'danger'|'neutral',MessageKey] {
  if (checks.some(({state}) => state === 'critical')) return ['danger','observability.healthCritical'];
  if (checks.some(({state}) => state === 'warning')) return ['warning','observability.healthWarning'];
  if (!checks.length || checks.some(({state}) => state === 'unknown')) return ['neutral','observability.healthUnknown'];
  return ['good','observability.healthGood'];
}

function Queues({items}: {items:ObservabilityHealth['queues']}) {
  const {t,number} = useText();
  const {elapsed} = useMeasures();
  return <div className="table-panel obs-table"><table aria-label={t('observability.queueTitle')}>
    <thead><tr><th scope="col">{t('observability.queue')}</th><th scope="col">{t('observability.pending')}</th>
      <th scope="col">{t('observability.oldest')}</th><th scope="col">{t('observability.failures')}</th></tr></thead>
    <tbody>{items.map(row => <tr key={row.name}>
      <th scope="row">{t(`observability.component.${row.name}`)}</th>
      <td data-label={t('observability.pending')}>{number(row.pending)}</td>
      <td data-label={t('observability.oldest')}>{elapsed(row.oldestSeconds)}</td>
      <td data-label={t('observability.failures')}>{number(row.failed)}</td>
    </tr>)}</tbody>
  </table></div>;
}

function Snapshot({data}: {data:ObservabilityClusterHealth}) {
  const {t} = useText();
  const checks = data.checks.filter(({name})=>!nodeChecks.has(name));
  const [tone,label] = summary(checks);
  return <>
    <HealthBanner tone={tone} label={label}/>
    <NodeCards heading="cluster.diagnostics" nodes={data.nodes ?? []} leaders={data.leaders ?? []} sampledAt={data.sampledAt}/>
    <div className="obs-health-grid">
      <section className="panel obs-checks" aria-labelledby="obs-checks">
        <h2 id="obs-checks">{t('observability.checks')}</h2>
        <ul className="obs-checklist">{checks.map(({name,state}) => <li key={name}>
          <span>{t(`observability.check.${name}`)}</span><StatusBadge state={state}/>
        </li>)}</ul>
      </section>
      <section className="obs-queues" aria-labelledby="obs-queues">
        <h2 id="obs-queues">{t('observability.queueTitle')}</h2>
        {data.queues.length ? <Queues items={data.queues}/> : <p className="obs-empty-inline muted">{t('observability.queuesUnavailable')}</p>}
      </section>
    </div>
    <section className="panel obs-endpoints" aria-labelledby="obs-monitoring">
      <div><h2 id="obs-monitoring">{t('observability.metrics')}</h2><p className="muted">{t('observability.metricsHelp')}</p></div>
      <code dir="ltr">{metricsPath}</code>
    </section>
  </>;
}

export function Health() {
  const {t} = useText();
  const {user} = useSession();
  const {data,error,refresh} = useResource<ObservabilityClusterHealth>(adminPath,pollHealth);
  return <>
    <div className="obs-tools">
      <div className="button-row">
        <Link className="btn" to="/status"><Icon name="globe"/>{t('observability.statusAction')}</Link>
        {user?.actions?.includes('tokens.accounts') && <Link className="btn" to="/admin/service-accounts"><Icon name="key"/>{t('observability.tokenSettings')}</Link>}
      </div>
      <Refreshed value={data?.sampledAt} onRefresh={refresh}/>
    </div>
    <ReadContent ready={!!data} error={error}>{data && <Snapshot data={data}/>}</ReadContent>
  </>;
}
