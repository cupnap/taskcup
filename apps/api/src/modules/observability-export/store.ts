import { Inject, Injectable } from '@nestjs/common';
import {
  idSchema, observabilityExportQuerySchema, observabilityExportRequestSchema,
  type Actor, type ObservabilityExport, type TokenScope,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, parse, wakeWorkOnCommit, type Transaction } from '../../core';
import { queryPage } from '../../core/pagination';
import { selectablePerson } from '../../core/selectable-people';
import { accountSessionProof } from '../sessions';

type Timestamp = 'since' | 'scheduledAt' | 'createdAt' | 'startedAt' | 'finishedAt';
export const exportExpiryDays = 7;
export const observabilityExportWork = 'observability.export';
type ExportRow = Omit<ObservabilityExport, Timestamp> & {
  since: Date | null;
  scheduledAt: Date;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
};
export type JobGrant = {owner_id: string; credential_id: string | null};
const columns = `id,state,cardinality(project_ids) AS "projectCount",since,scheduled_at AS "scheduledAt",
  created_at AS "createdAt",started_at AS "startedAt",finished_at AS "finishedAt",row_count::int AS "rowCount",failure`;
const format = (row: ExportRow): ObservabilityExport => ({
  ...row,
  since: row.since?.toISOString() ?? null,
  scheduledAt: row.scheduledAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
  startedAt: row.startedAt?.toISOString() ?? null,
  finishedAt: row.finishedAt?.toISOString() ?? null,
});
export const missingExport = () => new ApiError(404,'NOT_FOUND','Resource not found');
export const notReady = () => new ApiError(409,'OBSERVABILITY_EXPORT_NOT_READY','Export is not ready');
const invalidDates = () => new ApiError(400,'INVALID_INPUT','Invalid export date range');

function dates(since?: string, runAt?: string) {
  const scheduled = runAt ? new Date(runAt) : new Date();
  const first = since ? new Date(since) : null;
  if (runAt && (!Number.isFinite(+scheduled) || +scheduled < Date.now())) throw invalidDates();
  if (first && (!Number.isFinite(+first) || first.getUTCFullYear() === 0 || first > scheduled)) throw invalidDates();
  return {first,scheduled};
}

export function publishExport(tx: Transaction, id: string, state: ObservabilityExport['state']) {
  tx.publish({type:'observability.export.changed',payload:{id,state}});
}

@Injectable()
export class ExportStore {
  constructor(
    @Inject(Database) readonly db: Database,
    @Inject(AccessService) readonly access: AccessService,
  ) {}

  async liveReader(client: PoolClient, grant: JobGrant, sessionId?: string): Promise<Actor | undefined> {
    const {rows:[person]} = await client.query<Pick<Actor,'id' | 'sysadmin' | 'language' | 'guest'>>(`
      SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
      FROM users u WHERE u.id=$1 AND ${selectablePerson('u')} AND NOT u.service_account FOR SHARE OF u`,[grant.owner_id]);
    if (!person) return;
    const actor: Actor = {...person,sessionId: sessionId ?? ''};
    if (grant.credential_id) {
      const {rows:[token]} = await client.query<{id: string; scopes: TokenScope[]}>(`
        SELECT t.id,t.scopes FROM api_tokens t WHERE t.id=$1 AND t.owner_id=$2
          AND t.expires_at>statement_timestamp() AND t.revoked_at IS NULL AND sso_personal_tokens_allowed(t.owner_id)
        FOR SHARE OF t`,[grant.credential_id,person.id]);
      if (!token) return;
      actor.token = {...token,serviceAccount:false};
    } else if (sessionId && !await accountSessionProof(client,actor)) return;
    if (await this.access.can(actor,'observability.export',{},client)) return actor;
  }

  private async requireReader(client: PoolClient, actor: Actor) {
    const reader = await this.liveReader(client,{owner_id:actor.id,credential_id:actor.token?.id ?? null}, actor.sessionId);
    if (!reader) throw new ApiError(403,'FORBIDDEN','Current permission is required to manage exports');
    return reader;
  }

  private async requireProjects(client: PoolClient, actor: Actor, projectIds: string[]) {
    if (projectIds.length === 0) return;
    const allowed = this.access.accessibleProjects(actor,'project.view','read');
    const result = await client.query(`SELECT a.id FROM (${allowed.sql}) a JOIN projects p ON p.id=a.id
      WHERE p.id=ANY($4::uuid[]) AND NOT p.archived AND p.id NOT IN (SELECT policy_blocked_projects('export'))`,
      [...allowed.values,projectIds]);
    if (result.rowCount !== projectIds.length) throw missingExport();
  }

  create(actor: Actor, input: unknown) {
    const {projectIds = [], since, runAt} = parse(observabilityExportRequestSchema,input);
    const {first,scheduled} = dates(since,runAt);
    return this.db.transaction(async tx => {
      const reader = await this.requireReader(tx.client,actor);
      await this.requireProjects(tx.client,reader,projectIds);
      const {rows:[row]} = await tx.client.query<ExportRow>(`INSERT INTO observability_exports(owner_id,credential_id,project_ids,since,scheduled_at)
        VALUES($1,$2,$3,$4,$5) RETURNING ${columns}`,[reader.id,reader.token?.id ?? null,projectIds,first,scheduled]);
      const job = format(row!);
      publishExport(tx,job.id,job.state);
      wakeWorkOnCommit(tx.client,observabilityExportWork);
      return job;
    });
  }

  async list(actor: Actor, input: unknown) {
    const page = parse(observabilityExportQuerySchema,input);
    const result = await queryPage<ExportRow>(this.db,{sql:`SELECT ${columns} FROM observability_exports
      WHERE owner_id=$1 ${page.state ? 'AND state=$2' : ''}`,values:page.state ? [actor.id,page.state] : [actor.id]},
      page,{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
    return {items:result.items.map(format),nextCursor:result.nextCursor};
  }

  async get(actor: Actor, id: string) {
    const {rows:[row]} = await this.db.pool.query<ExportRow>(`SELECT ${columns} FROM observability_exports WHERE id=$1 AND owner_id=$2`,
      [parse(idSchema,id),actor.id]);
    if (!row) throw missingExport();
    return format(row);
  }

  cancel(actor: Actor, id: string) {
    parse(idSchema,id);
    return this.db.transaction(async tx => {
      const {rows:[row]} = await tx.client.query<ExportRow>(`SELECT ${columns} FROM observability_exports WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
        [id,actor.id]);
      if (!row) throw missingExport();
      await this.requireReader(tx.client,actor);
      if (row.state === 'cancelled') return format(row);
      if (row.state !== 'queued' && row.state !== 'running')
        throw new ApiError(409,'OBSERVABILITY_EXPORT_FINISHED','Export is already finished');
      const {rows:[result]} = await tx.client.query<ExportRow>(`UPDATE observability_exports SET state='cancelled',
        finished_at=clock_timestamp(),lease_until=NULL WHERE id=$1 RETURNING ${columns}`,[id]);
      publishExport(tx,id,'cancelled');
      return format(result!);
    });
  }
}
