import { Link } from 'react-router-dom';
import type { Action, IntegrationCard, IntegrationsOverview as Overview } from '@taskcup/shared';
import { hasPermission } from '../../feature';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Notice, Title } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import { Icon, type IconName } from '../../ui/icon';
import { overviewPermission } from './permission';

type Fact = [MessageKey, string];
type View = { icon: IconName; title: MessageKey; empty: MessageKey; to: string; facts: Fact[] };

function useView(card: IntegrationCard, actions?: readonly Action[]): View {
  const { t, number } = useText();
  const errors: Fact[] = 'errors' in card ? [['integrations-overview.errors', number(card.errors)]] : [];
  switch (card.kind) {
    case 'tokens':
      return {
        icon: 'key', title: 'integrations-overview.tokens.title', empty: 'integrations-overview.tokens.empty',
        to: actions?.includes('tokens.accounts') ? '/admin/service-accounts' : '/admin/tokens',
        facts: [['integrations-overview.tokens.tokens', number(card.tokens)], ['integrations-overview.tokens.accounts', number(card.accounts)]],
      };
    case 'webhooks':
      return {
        icon: 'broadcast', title: 'integrations-overview.webhooks.title', empty: 'integrations-overview.webhooks.empty', to: '/admin/webhooks',
        facts: [['integrations-overview.webhooks.webhooks', number(card.webhooks)], ...errors],
      };
    case 'mail':
      return {
        icon: 'mail', title: 'integrations-overview.mail.title', empty: 'integrations-overview.mail.empty', to: '/admin/mail',
        facts: [
          ['integrations-overview.mail.outgoing', t(card.outgoing ? 'integrations-overview.mail.outgoingOn' : 'integrations-overview.mail.outgoingOff')],
          ['integrations-overview.mail.handlers', number(card.handlers)], ...errors,
        ],
      };
    case 'git':
      return {
        icon: 'git', title: 'integrations-overview.git.title', empty: 'integrations-overview.git.empty', to: '/admin/git',
        facts: [['integrations-overview.git.connections', number(card.connections)],
          ['integrations-overview.git.repositories', number(card.repositories)], ...errors],
      };
    case 'plugins':
      return {
        icon: 'puzzle', title: 'integrations-overview.plugins.title', empty: 'integrations-overview.plugins.empty', to: '/admin/plugins',
        facts: [['integrations-overview.plugins.installed', number(card.installed)],
          ['integrations-overview.plugins.enabled', number(card.enabled)], ...errors],
      };
    case 'chat':
      return {
        icon: 'bot', title: 'integrations-overview.chat.title', empty: 'integrations-overview.chat.empty', to: '/admin/chat',
        facts: [['integrations-overview.chat.apps', number(card.apps)],
          ['integrations-overview.chat.channels', number(card.channels)], ...errors],
      };
    case 'mcp':
      return {
        icon: 'plug', title: 'integrations-overview.mcp.title', empty: 'integrations-overview.mcp.empty', to: '/admin/mcp',
        facts: [['integrations-overview.mcp.groups', number(card.groups)], ['integrations-overview.mcp.sessions', number(card.sessions)]],
      };
  }
}

function Card({ card, actions }: { card: IntegrationCard; actions?: readonly Action[] }) {
  const { t, number } = useText();
  const view = useView(card, actions);
  const failures = 'errors' in card ? card.errors : 0;
  const titleId = 'integration-' + card.kind;
  return (
    <section className={'panel integration-card ' + card.state} aria-labelledby={titleId}>
      <header>
        <span className="integration-icon"><Icon name={view.icon} /></span>
        <h2 id={titleId}>{t(view.title)}</h2>
        <span className={'integration-state ' + card.state}>
          {t(`integrations-overview.state.${card.state}`, { count: number(failures) })}
        </span>
      </header>
      <dl>
        {view.facts.map(([label, value]) => (
          <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {card.state === 'unconfigured' && <p className="muted integration-hint">{t(view.empty)}</p>}
      <Link className="integration-link" to={view.to}>
        {t(card.state === 'unconfigured' ? 'integrations-overview.configure' : 'integrations-overview.open')}
        <Icon name="arrow" />
      </Link>
    </section>
  );
}

export function IntegrationsOverview() {
  const { t, date } = useText();
  const { user } = useSession();
  const allowed = hasPermission(overviewPermission, user?.actions);
  const result = useResource<Overview>(allowed ? '/admin/integrations/overview' : null);
  return (
    <>
      <Title title={t('integrations-overview.title')} />
      <p className="muted integration-lead">{t('integrations-overview.lead')}</p>
      {!allowed ? <Notice error="FORBIDDEN" /> : result.error ? <Notice error={result.error} /> : !result.data ? <Loading /> : (
        <>
          <div className="integration-cards">
            {result.data.cards.map((card) => <Card key={card.kind} card={card} actions={user?.actions} />)}
          </div>
          <p className="muted integration-since">{t('integrations-overview.since', { date: date(result.data.since) })}</p>
        </>
      )}
    </>
  );
}
