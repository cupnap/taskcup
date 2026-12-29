import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {oauthApiScopesSql} from '../../core/oauth-resources';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';

export const oauthWebhookLifetime="interval '30 days'";
export const oauthWebhookLive='(s.oauth_auto_renew OR s.oauth_expires_at>statement_timestamp())';
export const oauthWebhookGap=`coalesce(oauth_gap_since,CASE WHEN NOT oauth_auto_renew
  AND oauth_expires_at<=least(statement_timestamp(),deleted_at) THEN oauth_expires_at END)`;
export const oauthWebhookReconnect=`(oauth_grant_id IS NOT NULL AND deleted_at IS NULL
  AND state='active' AND NOT oauth_auto_renew AND oauth_expires_at>statement_timestamp()
  AND oauth_expires_at<=statement_timestamp()+interval '7 days')`;

@Injectable()
export class OAuthWebhookRenewal extends Retention {
  protected override readonly idleDelayMs=positiveSetting('OAUTH_WEBHOOK_RENEW_INTERVAL_MS',3600000);

  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    // Managed leases remain covered while the worker is down. Delivery itself
    // still checks the current grant and project rights before each attempt.
    const {rowCount}=await this.db.pool.query(`
      WITH due AS (
        SELECT s.id FROM webhook_subscriptions s
        JOIN oauth_live_grants g ON g.id=s.oauth_grant_id
        WHERE s.oauth_auto_renew AND s.state='active' AND s.deleted_at IS NULL
          AND s.oauth_expires_at<=statement_timestamp()+interval '7 days'
          AND 'manage:webhook'=ANY(g.scopes) AND g.scopes && ${oauthApiScopesSql}
        ORDER BY s.oauth_expires_at,s.id LIMIT $1 FOR UPDATE OF s SKIP LOCKED
      )
      UPDATE webhook_subscriptions s SET oauth_expires_at=statement_timestamp()+${oauthWebhookLifetime}
      FROM due WHERE s.id=due.id`,[this.batchSize]);
    return rowCount;
  }
}
