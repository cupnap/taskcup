import {Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy} from '@nestjs/common';
import {Database, type Transaction} from '../../core';
import {demoMode} from '../../core/demo-mode';
import {purgeIssueRows} from '../issue-ops';
import {demoAdmissionLock} from './admission';

type Visit = {user_id: string; project_id: string};

@Injectable()
export class DemoCleanup implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(@Inject(Database) private readonly db: Database) {}

  onApplicationBootstrap() {
    if (demoMode()) this.schedule(0);
  }

  wake() {
    if (this.running) return;
    clearTimeout(this.timer);
    this.schedule(0);
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.purge().then(async count => {
        if (count) this.schedule(0);
        else this.schedule(await this.compact() ? 50 : 10_000);
      }).catch(() => {
        Logger.warn('Demo cleanup will retry','DemoCleanup');
        this.schedule(10_000);
      }).finally(() => { this.running = undefined; });
    },delay).unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  purge() {
    return this.db.transaction(async tx => {
      const {rows:visits} = await tx.client.query<Visit>(`
        SELECT user_id,project_id FROM demo_visits WHERE idle_expires_at<=statement_timestamp()
        ORDER BY idle_expires_at,user_id LIMIT 16 FOR UPDATE SKIP LOCKED`);
      if (visits.length) await this.remove(tx,visits);
      return visits.length;
    });
  }

  private compact() {
    return this.db.transaction(async ({client}) => {
      // Keep admission free while there are visitors. On an empty stand, rebuild one genuinely
      // oversized set of indexes per transaction so repeated visits can release its disk space.
      const {rows:[lock]} = await client.query<{held:boolean}>(`
        SELECT CASE WHEN NOT EXISTS (SELECT FROM demo_visits)
          THEN pg_try_advisory_xact_lock(hashtext($1)) ELSE false END AS held`,[demoAdmissionLock]);
      if (!lock?.held) return false;
      const {rows:[candidate]} = await client.query<{name:string}>(`
        SELECT format('%I.%I',t.schemaname,t.relname) AS name
        FROM pg_stat_user_tables t JOIN pg_index i ON i.indrelid=t.relid
        WHERE t.schemaname='public' AND t.n_live_tup=0
          AND NOT EXISTS (SELECT FROM demo_visits)
        GROUP BY t.relid,t.schemaname,t.relname
        HAVING pg_indexes_size(t.relid)>greatest(524288, count(*)*32768)
        ORDER BY pg_indexes_size(t.relid) DESC LIMIT 1`);
      if (!candidate) return false;
      await client.query('REINDEX TABLE ' + candidate.name);
      return true;
    },{timeoutMs:1000});
  }

  private async remove(tx: Transaction, visits: Visit[]) {
    const {client} = tx;
    const projects = visits.map(visit => visit.project_id);
    const visitors = visits.map(visit => visit.user_id);
    const {rows: roster} = await client.query<{user_id:string}>('SELECT user_id FROM demo_people WHERE visit_id=ANY($1::uuid[])', [visitors]);
    const people = roster.map(row => row.user_id);
    const {rows: issues} = await client.query<{id:string}>('SELECT id FROM issues WHERE project_id=ANY($1::uuid[])', [projects]);
    const ids = issues.map(row => row.id);
    // User/project identifiers also occur in the journal and outbox, which have no foreign keys.
    await client.query('DELETE FROM audit_entries WHERE project_id=ANY($1::uuid[]) OR actor_id=ANY($2::uuid[])', [projects,people]);
    const eventScope = `payload->>'projectId'=ANY($1::text[]) OR payload->'projectIds' ?| $1::text[]
        OR payload->>'issueId'=ANY($2::text[]) OR payload->'issueIds' ?| $2::text[]
        OR payload->>'userId'=ANY($3::text[]) OR payload->>'actorId'=ANY($3::text[])
        OR payload->'userIds' ?| $3::text[]`;
    await client.query('DELETE FROM outbox_events WHERE ' + eventScope, [projects,ids,people]);
    await client.query('DELETE FROM outbox_dead_letters WHERE ' + eventScope, [projects,ids,people]);
    await purgeIssueRows({...tx,publish: event => {
      if (event.type === 'issue-ops.trash.purged') tx.publish(event);
    }},ids,'project');
    // Board deletion preserves sprint records for reports. A demo expiration removes both.
    await client.query('DELETE FROM board_sprints WHERE project_id=ANY($1::uuid[])', [projects]);
    await client.query('DELETE FROM demo_visits WHERE user_id=ANY($1::uuid[])', [visitors]);
    await client.query('DELETE FROM projects WHERE id=ANY($1::uuid[])', [projects]);
    await client.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [people]);
    // Expired identities cannot become active again and need no scoped versions.
    await client.query('DELETE FROM permission_scope_changes WHERE subject=ANY($1::uuid[]) OR target=ANY($1::uuid[])',
      [[...projects,...people]]);
  }
}
