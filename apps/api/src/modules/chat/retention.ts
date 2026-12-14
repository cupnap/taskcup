import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';

@Injectable()
export class ChatRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    return this.db.transaction(async ({client})=>{
      const proofs=await client.query(`DELETE FROM chat_link_proofs WHERE code_hash IN (
        SELECT code_hash FROM chat_link_proofs WHERE expires_at<statement_timestamp() ORDER BY expires_at LIMIT 1000)`);
      const oauth=await client.query(`DELETE FROM chat_oauth_states WHERE state_hash IN (
        SELECT state_hash FROM chat_oauth_states WHERE expires_at<statement_timestamp() ORDER BY expires_at LIMIT 1000)`);
      const receipts=await client.query(`DELETE FROM chat_inbound_receipts WHERE (installation_id,delivery_id) IN (
        SELECT installation_id,delivery_id FROM chat_inbound_receipts
        WHERE received_at<statement_timestamp()-interval '7 days'
        ORDER BY received_at,installation_id,delivery_id LIMIT 1000)`);
      const jobs=await client.query(`DELETE FROM chat_deliveries WHERE id IN (
        SELECT id FROM chat_deliveries WHERE created_at<statement_timestamp()-interval '7 days'
        ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const secrets=await client.query(`DELETE FROM integration_secrets WHERE namespace='chat.message' AND reference IN (
        SELECT reference FROM integration_secrets s WHERE namespace='chat.message'
        AND NOT EXISTS (SELECT 1 FROM chat_deliveries d WHERE d.id=s.reference::uuid)
        ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const rateLimits=await client.query(`DELETE FROM chat_provider_rate_limits WHERE (provider,scope,method) IN (
        SELECT provider,scope,method FROM chat_provider_rate_limits
        WHERE busy_until<statement_timestamp() AND blocked_until<statement_timestamp()-interval '7 days'
        ORDER BY blocked_until,provider,scope,method LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      return Math.max(...[proofs,oauth,receipts,jobs,secrets,rateLimits].map(result=>result.rowCount??0));
    });
  }
}
