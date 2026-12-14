import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import {SecretStore} from '../secrets';
import {oauthPendingSecret} from './sync-store';

@Injectable()
export class PeerSyncRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {super();}

  purge() {
    return this.db.transaction(async ({client})=>{
      const old=await client.query(`DELETE FROM peer_sync_comment_receipts receipt USING (
        SELECT issue_id,actor_id,request_id FROM peer_sync_comment_receipts
        WHERE created_at<statement_timestamp()-interval '180 days' ORDER BY created_at,request_id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) expired WHERE receipt.issue_id=expired.issue_id AND receipt.actor_id=expired.actor_id
        AND receipt.request_id=expired.request_id`);
      const worklogs=await client.query(`DELETE FROM peer_sync_worklog_receipts receipt USING (
        SELECT issue_id,actor_id,request_id FROM peer_sync_worklog_receipts
        WHERE created_at<statement_timestamp()-interval '180 days' ORDER BY created_at,request_id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) expired WHERE receipt.issue_id=expired.issue_id AND receipt.actor_id=expired.actor_id
        AND receipt.request_id=expired.request_id`);
      const {rows:expired}=await client.query<{site_id:string}>(`
        UPDATE peer_sync_configurations SET authorization_state='required',oauth_state_hash=NULL,oauth_deadline=NULL,
          oauth_user_id=NULL,oauth_session_id=NULL,oauth_request_id=NULL
        WHERE site_id IN (
          SELECT site_id FROM peer_sync_configurations WHERE authorization_state='pending' AND oauth_deadline<statement_timestamp()
          ORDER BY oauth_deadline,site_id LIMIT 1000 FOR UPDATE SKIP LOCKED
        ) RETURNING site_id`);
      for (const site of expired) await this.secrets.remove(client,oauthPendingSecret(site.site_id));
      return Math.max(old.rowCount??0,worklogs.rowCount??0,expired.length);
    });
  }
}
