import {Inject, Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {
  planSourceKey, tokenAllows, type Actor, type DomainEvent, type Plan, type PlanCreate, type PlanSource, type PlanSummary, type PlanUpdate,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {notFound} from '../../core/errors';
import {auditContext} from '../../core/audit';
import {byName, queryPage} from '../../core/pagination';
import {selectablePerson} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {BoardConfig} from '../boards';
import {SavedFilters} from '../query';

type Connection = Pick<PoolClient, 'query'>;
type PlanRecord = Omit<Plan,'sources'> & {sources: PlanSource[]};
type PlanOperation = Extract<DomainEvent,{type:'plans.changed'}>['payload']['operation'];
type Level = 'read' | 'edit' | 'manage';
export const planNotFound = () => notFound();
export const planConflict = () => new ApiError(409, 'CONFLICT', 'The plan has changed. Reload it and try again.');
const sourcesIncomplete = () => new ApiError(409, 'CONFLICT', 'Restore access to all plan sources before changing them.');
const forbidden = () => new ApiError(403, 'FORBIDDEN', 'You do not have permission to change this plan');

const matchesShare = (user: string) => `(s.kind='user' AND s.principal_id=${user}
  OR s.kind='group' AND s.principal_id IN (
    SELECT group_id FROM permission_effective_group_members WHERE user_id=${user}
  ))`;
const sharedWith = (user: string, editors = false) => `EXISTS (
  SELECT FROM plan_shares s WHERE s.plan_id=p.id AND ${matchesShare(user)}
  ${editors ? "AND s.role='editor'" : ''}
)`;
export const planVisible = (user: string, showDeleted = 'FALSE') =>
  `(p.deleted_at IS NULL OR ${showDeleted}) AND (p.owner_id=${user} OR p.access='authenticated' OR ${sharedWith(user)})`;
const summaryColumns = `p.id,p.name,p.description,p.access,p.version,p.owner_id AS "ownerId",
  p.owner_id=$1 AS "canManage",(p.owner_id=$1 OR ${sharedWith('$1',true)}) AS "canEdit"`;

function capabilities<T extends PlanSummary>(actor:Actor,plan:T): T {
  return tokenAllows(actor,'plans.change',true) ? plan : {...plan,canEdit:false,canManage:false};
}

export function publishPlanChange(tx: Transaction, actor: Actor, planId: string, operation: PlanOperation) {
  const audit = auditContext.getStore();
  if (audit) audit.objectId = planId;
  tx.publish({type:'plans.changed',payload:{planId,actorId:actor.id,operation}});
}

@Injectable()
export class Plans {
  constructor(
    @Inject(Database) readonly db: Database,
    @Inject(AccessService) readonly access: AccessService,
    @Inject(BoardConfig) private readonly boards: BoardConfig,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  async list(actor: Actor, page: {limit: number; cursor?: string}) {
    if (actor.guest) return {items: [], nextCursor: null};
    const result = await queryPage<PlanSummary>(this.db, {
      sql: `SELECT ${summaryColumns} FROM plans p WHERE ${planVisible('$1')}`,
      values: [actor.id], cursorContext: 'plans/directory/' + actor.id,
    }, page, byName);
    return {...result,items:result.items.map(plan => capabilities(actor,plan))};
  }

  async require(actor: Actor, id: string, client: Connection = this.db.pool, level: Level = 'read', lock = false): Promise<PlanRecord> {
    if (actor.guest || !await this.access.can(actor, 'plans.view', {}, client, 'read')) throw planNotFound();
    const {rows: [plan]} = await client.query<PlanRecord>(
      `SELECT ${summaryColumns},p.sources,p.exclusions,p.default_view_id AS "defaultViewId",
        coalesce((SELECT jsonb_agg(jsonb_build_object('kind',s.kind,'id',s.principal_id,'role',s.role)
          ORDER BY s.kind,s.principal_id) FROM plan_shares s WHERE s.plan_id=p.id AND p.owner_id=$1),'[]'::jsonb) AS shares,
        (SELECT id FROM plan_scenarios WHERE plan_id=p.id AND is_default) AS "defaultScenarioId"
       FROM plans p WHERE p.id=$2 AND ${planVisible('$1')}${lock ? ' FOR UPDATE OF p' : ''}`, [actor.id,id],
    );
    if (!plan) throw planNotFound();
    if (level !== 'read' && (!plan.canEdit || level === 'manage' && !plan.canManage ||
        !await this.access.can(actor, 'plans.change', {}, client, 'write'))) throw forbidden();
    return plan;
  }

  // A writer may be waiting for the plan row while an owner revokes the share.
  // Re-read the ACL in a new statement after obtaining the lock.
  async lockForChange(tx: Transaction, actor: Actor, id: string, level: 'edit' | 'manage' = 'edit') {
    await this.access.lockPermissionChanges(tx.client, 'shared');
    await this.require(actor, id, tx.client, level, true);
    const plan = await this.require(actor, id, tx.client, level);
    await requireLiveMutationToken(tx.client, actor);
    return plan;
  }

  async readableSources(actor: Actor, sources: readonly PlanSource[], client: Connection = this.db.pool) {
    const projects = sources.filter(({kind}) => kind === 'project').map(({id}) => id);
    const allowed = this.access.projectListScope(actor, 'project.view');
    const projectIds = new Set(projects.length ? (await client.query<{id:string}>(
      `SELECT p.id FROM projects p WHERE NOT p.archived AND p.id=ANY($${allowed.values.length+1}::uuid[])
       AND p.id IN (SELECT id FROM (${allowed.sql}) visible_projects)`, [...allowed.values,projects],
    )).rows.map(({id}) => id) : []);
    const readable: PlanSource[] = [];
    for (const source of sources) {
      try {
        if (source.kind === 'project' && !projectIds.has(source.id.toLowerCase())) continue;
        if (source.kind === 'board') await this.boards.readable(actor, source.id, client);
        if (source.kind === 'filter') await this.filters.find(actor, source.id, client);
        readable.push(source);
      } catch (error) {
        if (!(error instanceof ApiError && error.getStatus() === 404)) throw error;
      }
    }
    return readable;
  }

  private async validateSources(actor: Actor, sources: PlanSource[], client: Connection) {
    if ((await this.readableSources(actor, sources, client)).length !== sources.length) throw planNotFound();
  }

  private async editSources(
    actor: Actor, current: PlanSource[], submitted: PlanSource[], removed: PlanSource[], client: Connection,
  ) {
    await this.validateSources(actor, submitted, client);
    const readable = await this.readableSources(actor, current, client);
    const readableKeys = new Set(readable.map(planSourceKey));
    const submittedKeys = new Set(submitted.map(planSourceKey));
    const removedKeys = new Set(removed.map(planSourceKey));
    if (removed.some(source => !readableKeys.has(planSourceKey(source)))) throw planNotFound();
    if (readable.length !== current.length &&
        (submitted.length !== readableKeys.size || submitted.some(source => !readableKeys.has(planSourceKey(source)))))
      throw sourcesIncomplete();

    // Omission can come from an older projection. Keep those slots and apply
    // the requested order to the slots of sources the caller actually sent.
    let index = 0;
    const ordered = current.filter(source => !removedKeys.has(planSourceKey(source)))
      .map(source => submittedKeys.has(planSourceKey(source)) ? submitted[index++]! : source)
      .concat(submitted.slice(index));
    if (ordered.length > 50) throw new ApiError(400, 'INVALID_INPUT', 'A plan can have at most 50 sources');
    return ordered;
  }

  private async replaceShares(client: Connection, id: string, shares: PlanCreate['shares']) {
    const users = shares.filter(({kind}) => kind === 'user').map(({id}) => id);
    const groups = shares.filter(({kind}) => kind === 'group').map(({id}) => id);
    const {rows: [count]} = await client.query<{count: number}>(
      `SELECT ((SELECT count(*) FROM users u WHERE u.id=ANY($1::uuid[]) AND ${selectablePerson('u')}) +
        (SELECT count(*) FROM permission_groups WHERE id=ANY($2::uuid[])))::integer AS count`, [users,groups],
    );
    if (count!.count !== shares.length) throw planNotFound();
    await client.query('DELETE FROM plan_shares WHERE plan_id=$1', [id]);
    await client.query(
      `INSERT INTO plan_shares(plan_id,kind,principal_id,role)
       SELECT $1,kind,id,role FROM jsonb_to_recordset($2::jsonb) AS s(kind text,id uuid,role text)`,
      [id,JSON.stringify(shares)],
    );
  }

  private async present(actor: Actor, plan: PlanRecord, client: Connection) {
    const sources = await this.readableSources(actor, plan.sources, client);
    return {...capabilities(actor,plan), sources,
      ...(plan.canManage && {sourcesIncomplete:sources.length !== plan.sources.length}),
      exclusions: plan.canManage ? plan.exclusions : {...plan.exclusions, typeIds: [], statusIds: [], issueIds: []}};
  }

  async get(actor: Actor, id: string) {
    return this.present(actor, await this.require(actor, id), this.db.pool);
  }

  async create(actor: Actor, input: PlanCreate) {
    if (actor.guest) throw forbidden();
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireLiveMutationToken(client, actor);
      await this.validateSources(actor,input.sources,client);
      const {rows: [plan]} = await client.query<{id: string}>(
        `INSERT INTO plans(owner_id,name,description,access,sources,exclusions) VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id`,
        [actor.id,input.name,input.description,input.access,JSON.stringify(input.sources),input.exclusions],
      );
      const id = plan!.id;
      await this.replaceShares(client,id,input.shares);
      await client.query(
        'INSERT INTO plan_scenarios(plan_id,name,is_default) VALUES ($1,$2,true)', [id,'Base'],
      );
      publishPlanChange(tx,actor,id,'created');
      return this.require(actor,id,client);
    });
  }

  async update(actor: Actor, id: string, input: PlanUpdate) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const current = await this.lockForChange(tx,actor,id,'manage');
      if (current.version !== input.version) throw planConflict();
      const sources = input.sources && await this.editSources(actor,current.sources,input.sources,input.removedSources ?? [],client);
      if (input.shares) await this.replaceShares(client,id,input.shares);
      await client.query(
        `UPDATE plans SET name=$2,description=$3,access=$4,sources=$5,exclusions=$6,
           version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
        [id,input.name ?? current.name,input.description ?? current.description,input.access ?? current.access,
          JSON.stringify(sources ?? current.sources),input.exclusions ?? current.exclusions],
      );
      publishPlanChange(tx,actor,id,'updated');
      return this.present(actor,await this.require(actor,id,client),client);
    });
  }

  async remove(actor: Actor, id: string, version: number) {
    return this.db.transaction(async tx => {
      const current = await this.lockForChange(tx,actor,id,'manage');
      if (current.version !== version) throw planConflict();
      await tx.client.query('UPDATE plans SET deleted_at=clock_timestamp() WHERE id=$1', [id]);
      publishPlanChange(tx,actor,id,'deleted');
    });
  }
}
