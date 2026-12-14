import { Inject, Injectable } from '@nestjs/common';
import type { Actor, ObservabilityAlert, ObservabilityCheckName, ObservabilityHealth, observabilityAlertEventStateSchema,
  observabilityAlertQuerySchema } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { output } from 'zod';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { queryPage } from '../../core/pagination';
import { requireOperationalWrite } from './write-access';

type Check = ObservabilityHealth['checks'][number];
type Severity = ObservabilityAlert['severity'];
const priority = {unknown:0,ok:1,warning:2,critical:3};
type AlertRow = {id:string;check:ObservabilityCheckName;severity:Severity;openedAt:Date;acknowledgedAt:Date|null;resolvedAt:Date|null};
const columns = `id,check_name AS "check",severity,opened_at AS "openedAt",acknowledged_at AS "acknowledgedAt",resolved_at AS "resolvedAt"`;

function notify(tx: Transaction, row: Pick<AlertRow,'id'|'check'|'severity'>, state: output<typeof observabilityAlertEventStateSchema>) {
  const {id,check,severity} = row;
  tx.publish({type:'observability.alert.changed',payload:{id,check,severity,state}});
}

@Injectable()
export class OperationalAlerts {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  list(page: output<typeof observabilityAlertQuerySchema>) {
    return queryPage<ObservabilityAlert>(this.db,{
      sql:`SELECT ${columns} FROM observability_alerts
        WHERE $1::text IS NULL OR CASE $1
          WHEN 'open' THEN acknowledged_at IS NULL AND resolved_at IS NULL
          WHEN 'acknowledged' THEN acknowledged_at IS NOT NULL AND resolved_at IS NULL
          ELSE resolved_at IS NOT NULL END`, values:[page.state ?? null],
    },page,{keys:[{column:'openedAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
  }

  acknowledge(actor: Actor, id: string) {
    return this.db.transaction(async tx => {
      const locked = (await tx.client.query<AlertRow>(`SELECT ${columns} FROM observability_alerts WHERE id=$1 FOR UPDATE`,[id])).rows[0];
      if (!locked) throw new ApiError(404,'NOT_FOUND','Resource not found');
      await requireOperationalWrite(this.access,tx.client,actor);
      if (locked.acknowledgedAt || locked.resolvedAt) return locked;
      const {rows:[updated]} = await tx.client.query<AlertRow>(
        `UPDATE observability_alerts SET acknowledged_at=clock_timestamp() WHERE id=$1 RETURNING ${columns}`,[id]);
      notify(tx,updated!,'acknowledged');
      return updated!;
    });
  }

  async reconcile(sampledAt: string, shared: Check[], local: Check[], replica: string) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      await this.lockReconciliation(client);
      if (shared.length) await client.query(`INSERT INTO observability_alert_watermark(sampled_at,signals) VALUES($1,$2)
        ON CONFLICT(singleton) DO UPDATE SET sampled_at=excluded.sampled_at,signals=excluded.signals
        WHERE observability_alert_watermark.sampled_at < excluded.sampled_at`,[sampledAt,JSON.stringify(shared)]);
      await client.query(`INSERT INTO observability_replica_samples(replica_id,sampled_at,expires_at,signals)
        VALUES($1,$2,statement_timestamp()+interval '45 seconds',$3)
        ON CONFLICT(replica_id) DO UPDATE SET sampled_at=excluded.sampled_at,expires_at=excluded.expires_at,signals=excluded.signals
        WHERE observability_replica_samples.sampled_at < excluded.sampled_at`, [replica,sampledAt,JSON.stringify(local)]);
      await client.query('DELETE FROM observability_replica_samples WHERE expires_at<=statement_timestamp()');
      const signals = await client.query<Check>(`SELECT signal.name,signal.state
        FROM (
          SELECT signals FROM observability_alert_watermark
          UNION ALL SELECT signals FROM observability_replica_samples
        ) samples CROSS JOIN LATERAL jsonb_to_recordset(samples.signals) signal(name text,state text)`);
      const checks = new Map<Check['name'],Check['state']>();
      for (const {name,state} of signals.rows)
        if (priority[state] >= priority[checks.get(name) ?? 'unknown']) checks.set(name,state);
      const active = await this.current(client);
      for (const [name,state] of checks) {
        if (state === 'unknown') continue;
        const old = active.get(name);
        if (state === 'ok') {
          if (!old) continue;
          await client.query('UPDATE observability_alerts SET resolved_at=clock_timestamp() WHERE id=$1',[old.id]);
          notify(tx,old,'resolved');
        } else if (!old) {
          const {rows:[opened]} = await client.query<AlertRow>(
            `INSERT INTO observability_alerts(check_name,severity) VALUES($1,$2) RETURNING ${columns}`,[name,state]);
          notify(tx,opened!,'open');
        } else if (old.severity !== state) {
          await client.query('UPDATE observability_alerts SET severity=$2 WHERE id=$1',[old.id,state]);
          const eligible = await client.query(`UPDATE observability_alerts SET severity_notified_at=$2 WHERE id=$1
            AND (severity_notified_at IS NULL OR severity_notified_at <= $2::timestamptz - interval '1 minute')`,[old.id,sampledAt]);
          if (eligible.rowCount) notify(tx,{...old,severity:state},'severityChanged');
        }
      }
      await client.query(`DELETE FROM observability_alerts WHERE id IN (
        SELECT id FROM observability_alerts WHERE resolved_at<statement_timestamp()-interval '30 days'
        ORDER BY resolved_at,id LIMIT 500)`);
    });
  }

  private async lockReconciliation(client: PoolClient) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('taskcup.observability.alerts'))");
  }

  private async current(client: PoolClient) {
    const {rows} = await client.query<AlertRow>(`SELECT ${columns} FROM observability_alerts WHERE resolved_at IS NULL FOR UPDATE`);
    return new Map(rows.map(row => [row.check,row]));
  }

  async recordDatabaseOutage({id,openedAt,resolvedAt}: {id:string;openedAt:string;resolvedAt:string}) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      await this.lockReconciliation(client);
      // Multiple replicas can observe the same outage with slightly different boundaries.
      const {rows:[overlap]} = await client.query<AlertRow>(`SELECT ${columns} FROM observability_alerts
        WHERE check_name='database' AND opened_at<=$2 AND (resolved_at IS NULL OR resolved_at>=$1)
        ORDER BY resolved_at NULLS FIRST,opened_at,id LIMIT 1 FOR UPDATE`,[openedAt,resolvedAt]);
      if (overlap) {
        await client.query(`UPDATE observability_alerts SET opened_at=least(opened_at,$2),
          resolved_at=greatest(resolved_at,$3) WHERE id=$1`,[overlap.id,openedAt,resolvedAt]);
        if (!overlap.resolvedAt) notify(tx,overlap,'resolved');
        return;
      }
      const {rows:[incident]} = await client.query<AlertRow>(`INSERT INTO observability_alerts(id,check_name,severity,opened_at,resolved_at)
        VALUES($1,'database','critical',$2,$3) ON CONFLICT(id) DO NOTHING RETURNING ${columns}`,[id,openedAt,resolvedAt]);
      if (incident) {
        notify(tx,incident,'open');
        notify(tx,incident,'resolved');
      }
    });
  }
}
