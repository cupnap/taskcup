import {Inject, Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import type {Action, Actor, IntegrationCard, IntegrationState, IntegrationsOverview} from '@taskcup/shared';
import {AccessService, Database} from '../../core';
import {pluginAdminScope} from '../../core/plugin-context';

type Query = Pick<PoolClient,'query'>;
type Counts = Record<string, number | boolean>;
const state = (configured: boolean, errors = 0): IntegrationState =>
  !configured ? 'unconfigured' : errors > 0 ? 'failing' : 'configured';

@Injectable()
export class IntegrationsOverviewReader {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async read(actor: Actor): Promise<IntegrationsOverview | null> {
    const client = this.db.pool;
    const can = (action: Action) => this.access.can(actor, action);
    const since = (await client.query<{since: Date}>("SELECT statement_timestamp()-interval '24 hours' AS since")).rows[0]!.since;
    const cards: IntegrationCard[] = [];
    if (await can('tokens.admin') || await can('tokens.accounts')) cards.push(await this.tokens(client));
    if (await can('webhook.manage')) cards.push(await this.webhooks(client, since));
    if (await can('mail.admin')) cards.push(await this.mail(client, since));
    if (await can('vcs.manage')) cards.push(await this.git(client, since));
    if (await can('plugins.configure')) cards.push(await this.plugins(client, actor, since));
    if (await can('chat.admin')) cards.push(await this.chat(client, since));
    if (await can('mcp.manage')) cards.push(await this.mcp(client));
    return cards.length ? {since: since.toISOString(), cards} : null;
  }

  private async counts<T extends Counts>(client: Query, sql: string, values: readonly unknown[] = []) {
    return (await client.query<T>(sql, [...values])).rows[0]!;
  }

  private async tokens(client: Query): Promise<IntegrationCard> {
    const row = await this.counts<{tokens: number; accounts: number}>(client, `SELECT
      (SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at>statement_timestamp()))::int AS tokens,
      (SELECT count(*) FROM users WHERE service_account AND active)::int AS accounts`);
    return {kind: 'tokens', state: state(row.tokens + row.accounts > 0), ...row};
  }

  private async webhooks(client: Query, since: Date): Promise<IntegrationCard> {
    const row = await this.counts<{webhooks: number; errors: number}>(client, `SELECT
      (SELECT count(*) FROM webhook_subscriptions WHERE project_id IS NULL AND deleted_at IS NULL)::int AS webhooks,
      (SELECT count(*) FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id=d.subscription_id
        WHERE d.status='failed' AND d.finished_at>=$1 AND s.project_id IS NULL)::int AS errors`, [since]);
    return {kind: 'webhooks', state: state(row.webhooks > 0, row.errors), ...row};
  }

  private async mail(client: Query, since: Date): Promise<IntegrationCard> {
    const row = await this.counts<{outgoing: boolean; handlers: number; errors: number}>(client, `SELECT
      EXISTS (SELECT 1 FROM mail_smtp) AS outgoing,
      (SELECT count(*) FROM mail_inbox_handlers)::int AS handlers,
      ((SELECT count(*) FROM mail_delivery WHERE state IN ('failed','uncertain') AND completed_at>=$1)
        + (SELECT count(*) FROM mail_inbox_logs WHERE status='error' AND at>=$1))::int AS errors`, [since]);
    return {kind: 'mail', state: state(row.outgoing || row.handlers > 0, row.errors), ...row};
  }

  private async git(client: Query, since: Date): Promise<IntegrationCard> {
    const row = await this.counts<{connections: number; repositories: number; errors: number}>(client, `SELECT
      (SELECT count(*) FROM vcs_connections)::int AS connections,
      (SELECT count(DISTINCT repository_id) FROM vcs_repository_projects)::int AS repositories,
      ((SELECT count(*) FROM vcs_deliveries WHERE status='failed' AND processed_at>=$1)
        + (SELECT count(*) FROM vcs_jobs WHERE status='failed' AND updated_at>=$1))::int AS errors`, [since]);
    return {kind: 'git', state: state(row.connections > 0, row.errors), ...row};
  }

  private async chat(client: Query, since: Date): Promise<IntegrationCard> {
    const row = await this.counts<{apps: number; channels: number; errors: number}>(client, `SELECT
      (SELECT count(*) FROM chat_installations WHERE tenant_id IS NOT NULL AND disabled_at IS NULL)::int AS apps,
      (SELECT count(*) FROM chat_project_channels)::int AS channels,
      (SELECT count(*) FROM chat_deliveries WHERE state='failed' AND created_at>=$1)::int AS errors`, [since]);
    return {kind: 'chat', state: state(row.apps > 0, row.errors), ...row};
  }

  private async mcp(client: Query): Promise<IntegrationCard> {
    const row = await this.counts<{groups: number; sessions: number}>(client, `SELECT
      coalesce((SELECT cardinality(groups) FROM mcp_settings),0)::int AS groups,
      (SELECT count(*) FROM mcp_sessions WHERE expires_at>statement_timestamp())::int AS sessions`);
    return {kind: 'mcp', state: state(row.groups > 0), ...row};
  }

  private async plugins(client: Query, actor: Actor, since: Date): Promise<IntegrationCard> {
    const scope = await pluginAdminScope(this.access, actor, client);
    const at = '$' + (scope.values.length + 1);
    const row = await this.counts<{installed: number; enabled: number; errors: number}>(client, `SELECT
      (SELECT count(*) FROM plugin_installations p WHERE ${scope.sql})::int AS installed,
      (SELECT count(*) FROM plugin_installations p WHERE p.enabled AND ${scope.sql})::int AS enabled,
      (SELECT count(*) FROM plugin_operations o JOIN plugin_installations p ON p.id=o.installation_id
        WHERE o.status='failed' AND o.created_at>=${at} AND ${scope.sql})::int AS errors`, [...scope.values, since]);
    return {kind: 'plugins', state: state(row.installed > 0, row.errors), ...row};
  }
}
