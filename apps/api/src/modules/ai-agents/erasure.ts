import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {Database, EventBus, registerBackfill, wakeWorkOnCommit} from '../../core';

async function eraseLockedSessions(client: PoolClient, rows: {id: string}[]) {
  if (!rows.length) return;
  const ids = rows.map(row => row.id);
  const {rowCount}=await client.query(`UPDATE automation_runs r SET ready_at=statement_timestamp()
    FROM ai_agent_sessions s WHERE s.id=ANY($1::uuid[]) AND r.id=s.automation_run_id AND r.status='queued'
    AND r.ready_at='infinity' AND coalesce(r.checkpoint #>> '{agent,sessionId}',r.context #>> '{agentContinuation,sessionId}')=s.id::text`, [ids]);
  // The delete trigger removes the sealed text in the same transaction.
  await client.query('DELETE FROM ai_agent_sessions WHERE id=ANY($1::uuid[])', [ids]);
  if (rowCount) wakeWorkOnCommit(client,'automation_runs');
}

registerBackfill({
  name: 'ai-agents.erased-owner-sessions',
  touches: ['ai_agent_sessions', 'automation_runs', 'integration_secrets'],
  portion: 100,
  async fill(client, after, size) {
    // Bound the scan even when erased owners account for only a few sessions.
    const {rows} = await client.query<{id: string; erased: boolean}>(`
      SELECT portion.id,u.deleted_at IS NOT NULL AS erased
      FROM (
        SELECT id,owner_id FROM ai_agent_sessions
        WHERE id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000') AND id IS DISTINCT FROM $1
        ORDER BY id LIMIT $2
      ) portion JOIN users u ON u.id=portion.owner_id
      ORDER BY portion.id`, [after, size]);
    const ids = rows.filter(row => row.erased).map(row => row.id);
    if (ids.length) {
      const {rows: locked} = await client.query<{id: string}>(
        'SELECT id FROM ai_agent_sessions WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
      await eraseLockedSessions(client, locked);
    }
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});

// Nobody can open the sessions of an erased account: their sealed texts go with it.
@Injectable()
export class AgentErasure implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;

  constructor(@Inject(Database) private readonly db: Database, @Inject(EventBus) private readonly bus: EventBus) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(async event => {
      if (event.type !== 'identity.account.changed' || event.payload.operation !== 'deleted') return;
      const {userId} = event.payload;
      await this.db.transaction(async ({client}) => {
        const {rows} = await client.query<{id: string}>(
          'SELECT id FROM ai_agent_sessions WHERE owner_id=$1 ORDER BY id FOR UPDATE', [userId]);
        await eraseLockedSessions(client, rows);
      });
    }, {mode: 'durable', name: 'ai-agents.erasure', types: ['identity.account.changed']});
  }

  onModuleDestroy() { this.unsubscribe?.(); }
}
