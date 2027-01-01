import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import {idTokenLifetimeSeconds} from './oidc';

@Injectable()
export class OAuthRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    const removedKeys=await this.db.pool.query(`WITH retired AS (
      DELETE FROM oauth_oidc_keys WHERE sign_until+$1 * interval '1 second'<=statement_timestamp() RETURNING reference)
      DELETE FROM integration_secrets WHERE namespace='oauth' AND reference IN (SELECT reference FROM retired)`,[idTokenLifetimeSeconds]);
    const counts:number[]=[removedKeys.rowCount??0];
    for (const [table,key] of [['oauth_reviews','token_hash'],['oauth_access_tokens','id']]) {
      const batch=await this.db.pool.query(`WITH expired AS (SELECT ${key} FROM ${table}
        WHERE expires_at<statement_timestamp() ORDER BY expires_at,${key} LIMIT 1000 FOR UPDATE SKIP LOCKED)
        DELETE FROM ${table} t USING expired WHERE t.${key}=expired.${key}`);
      counts.push(batch.rowCount??0);
    }
    const registrations=await this.db.transaction(async ({client})=>{
      const {rows}=await client.query<{id:string}>(`SELECT c.id FROM oauth_clients c WHERE c.owner_id IS NULL AND NOT c.approved AND (c.metadata_url IS NULL OR c.enabled)
        AND c.created_at<statement_timestamp()-interval '24 hours' AND NOT EXISTS(SELECT FROM oauth_grants g WHERE g.client_id=c.id)
        ORDER BY c.created_at,c.id LIMIT 1000 FOR UPDATE OF c SKIP LOCKED`);
      if(!rows.length) return 0;
      // A consent may have committed after the selection snapshot but before its
      // client row was locked. Recheck grants under the lock with a fresh snapshot.
      const deleted=await client.query(`DELETE FROM oauth_clients c WHERE c.id=ANY($1::uuid[])
        AND NOT EXISTS(SELECT FROM oauth_grants g WHERE g.client_id=c.id)`,[rows.map(row=>row.id)]);
      return deleted.rowCount??0;
    });
    counts.push(registrations);
    // Keep used refresh hashes for as long as a descendant can still refresh.
    const batch=await this.db.pool.query(`WITH expired AS (SELECT f.id FROM oauth_families f
      WHERE f.created_at<statement_timestamp()-interval '1 hour' AND (f.revoked_at IS NOT NULL
        OR (NOT EXISTS(SELECT FROM oauth_refresh_tokens r WHERE r.family_id=f.id AND r.used_at IS NULL AND r.expires_at>now())
          AND NOT EXISTS(SELECT FROM oauth_access_tokens a WHERE a.family_id=f.id AND a.revoked_at IS NULL AND a.expires_at>now())))
      ORDER BY f.created_at,f.id LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM oauth_families f USING expired WHERE f.id=expired.id`);
    return Math.max(...counts,batch.rowCount??0);
  }
}
