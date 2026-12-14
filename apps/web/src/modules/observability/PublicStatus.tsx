import type { ObservabilityPublicStatus } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Logo, Title } from '../../ui/components';
import { LocaleSelect } from '../../ui/LocaleSelect';
import { useResource } from '../../ui/hooks';
import { HealthBanner, Refreshed } from './display';

const pollStatus = {interval:30_000};
const presentations: Record<ObservabilityPublicStatus['status'], ['good'|'warning'|'danger'|'neutral',MessageKey]> = {
  operational:['good','observability.statusSummaryOperational'],
  degraded:['warning','observability.statusSummaryDegraded'],
  outage:['danger','observability.statusSummaryOutage'],
  unknown:['neutral','observability.statusSummaryUnknown'],
};

export function PublicStatus() {
  const {t,locale} = useText();
  const {user,setAuthLanguage} = useSession();
  const {data,error,refresh} = useResource<ObservabilityPublicStatus>('/status',pollStatus);
  const [tone,label] = presentations[data?.status ?? 'unknown'];
  return <div className="obs-public">
    <header className="obs-public-header">
      <Logo/>
      {(!user || user.anonymous) && <LocaleSelect value={locale} aria-label={t('identity.language')}
        onChange={setAuthLanguage} />}
    </header>
    <main className="obs-public-main">
      <Title title={t('observability.publicStatus')}><Refreshed value={data?.checkedAt} onRefresh={refresh}/></Title>
      <div aria-live="polite">
        {!data && !error ? <Loading/> : <HealthBanner tone={tone} label={label}>
          {error && <small>{t('observability.statusUnavailableHint')}</small>}
        </HealthBanner>}
      </div>
    </main>
  </div>;
}
