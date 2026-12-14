import {Inject, Injectable} from '@nestjs/common';
import type {Actor, BulkOperation, BulkTask, BulkTaskInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, visibleIssues, type Transaction} from '../../core';
import {currentQueuedActor, queueCredential, type QueuedCredential} from '../../core/queued-actor';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueItemTransferQueue,runIssueTransferItem,type IssueTransferItemResult} from '../../core/issue-transfer-items';
import {TaskRetention} from '../../core/task-retention';
import {auditContext} from '../../core/audit';
import {BulkSelections, type BulkTarget} from './selection';

export type TaskRow = {
  id: string;
  actor_id: string;
  credential: QueuedCredential;
  kind: BulkTask['kind'];
  operation: BulkOperation | null;
  notify: boolean;
  state: BulkTask['state'];
  total: number;
  processed: number;
  succeeded: number;
  attempts: number;
  created_at: Date;
  updated_at: Date;
};

type TaskItem = {issue_id: string | null; project_id: string | null};
export type ApplyBulkOperation = (
  tx: Transaction, actor: Actor, target: BulkTarget, operation: BulkOperation, notify: boolean,
) => Promise<unknown>;

const creationLease = "clock_timestamp()+interval '1 minute'";
const taskTable = 'bulk_tasks';
const createInterrupted = 'BULK_CREATE_INTERRUPTED';
const missing = () => new ApiError(404,'NOT_FOUND','Work item or task not found');
const accepted = (task: TaskRow): BulkTask => ({
  id:task.id, kind:task.kind, state:task.state, total:task.total, processed:task.processed, succeeded:task.succeeded,
  createdAt:task.created_at.toISOString(),updatedAt:task.updated_at.toISOString(),results:[],
});

@Injectable()
export class BulkTaskRetention extends TaskRetention {
  constructor(@Inject(Database) db: Database) {
    super(db,{table:taskTable,setting:'BULK_TASK_RETENTION_DAYS',days:30,retainsEvent:'bulk.completed'});
  }
}

@Injectable()
export class BulkTasks {
  readonly queue: IssueItemTransferQueue;
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BulkSelections) private readonly selection: BulkSelections,
  ) {
    this.queue = new IssueItemTransferQueue(db,{
      table:taskTable,owners:'bulk_task_owners',dispatchSequence:'bulk_task_dispatch_order',
      lock:'bulk.tasks',quota:3,quotaCode:'BULK_TASK_LIMIT',
    });
  }

  async enqueue(actor: Actor, input: BulkTaskInput, signal?: AbortSignal): Promise<BulkTask> {
    await this.requireChange(actor);
    const targets = await this.selection.resolve(actor,input.selection,signal);
    // Current and historical keys may both resolve to the same issue.
    const seen = new Set<string>();
    const unique = targets.filter(target => !target || (!seen.has(target.id) && seen.add(target.id)));
    return this.db.transaction(async tx => {
      await requireLiveMutationToken(tx.client,actor);
      await this.requireChange(actor,tx.client);
      if (!input.notify) {
        const targets = unique.flatMap(target => target ? [target] : []);
        const operation = input.operation;
        const destinations = operation.kind === 'move'
          ? targets.flatMap(target => {
            const projectId = (operation.overrides?.[target.id] ?? operation.destination).projectId;
            return projectId === target.projectId ? [] : [projectId];
          }) : [];
        await this.requireSilentAdmission(tx,actor,targets.map(target => target.id),destinations);
      }
      const task = await this.createTask(tx,actor,input.operation.kind,input.operation,input.notify,unique);
      if (!unique.length) return accepted(await this.complete(tx,task,'completed'));
      return accepted(task);
    });
  }

  private async createTask(
    tx: Transaction, actor: Actor, kind: TaskRow['kind'], operation: BulkOperation | null, notify: boolean,
    items: (BulkTarget | null)[],
  ) {
    await this.queue.admit(tx,actor.id);
    const {rows:[task]} = await tx.client.query<TaskRow>(
      `INSERT INTO bulk_tasks(actor_id,credential,kind,operation,notify,total,ready_at)
       VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $3='create' THEN ${creationLease} ELSE clock_timestamp() END) RETURNING *`,
      [actor.id,queueCredential(actor),kind,operation,notify,items.length],
    );
    await tx.client.query(
      `INSERT INTO bulk_task_items(task_id,item_index,issue_id,project_id)
       SELECT $1,ordinal-1,(target->>'id')::uuid,(target->>'projectId')::uuid
       FROM jsonb_array_elements($2) WITH ORDINALITY input(target,ordinal)`,
      [task!.id,JSON.stringify(items)],
    );
    return task!;
  }

  beginCreation(actor: Actor, notify: boolean, projects: string[], count: number) {
    return this.db.transaction(async tx => {
      await this.requireChange(actor,tx.client);
      await requireLiveMutationToken(tx.client,actor);
      if (!notify) await this.requireSilentAdmission(tx,actor,[],projects);
      return this.createTask(tx,actor,'create',null,notify,Array<null>(count).fill(null));
    });
  }

  createItem<T>(
    actor: Actor, taskId: string, index: number, projectId: string | null,
    work: (tx: Transaction, actor: Actor) => Promise<{id:string;result:T}>,
  ) {
    return auditContext.exit(() => this.db.transaction(async tx => {
      const task = await this.ownTask(tx.client,actor,taskId,true);
      if (!['queued','running'].includes(task.state) || task.processed !== index)
        throw new ApiError(409,createInterrupted,'Bulk creation was interrupted');
      const result = await runIssueTransferItem(this.db,tx,async itemTx => {
        if (!projectId) throw new ApiError(400,'INVALID_INPUT','Invalid work item');
        const current = await currentQueuedActor(itemTx.client,actor.id,projectId,task.credential);
        if (!current) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
        await this.requireChange(current,itemTx.client);
        await requireLiveMutationToken(itemTx.client,current,projectId);
        await this.requireNotifications(itemTx,current,projectId,task.notify);
        return work(itemTx,{...current,language:actor.language});
      });
      const target = projectId && result.value ? {id:result.value.id,projectId} : undefined;
      await this.recordItem(tx,task,result,target);
      return result;
    }));
  }

  async status(actor: Actor, id: string): Promise<BulkTask> {
    const task = await this.ownTask(this.db.pool,actor,id);
    return this.report(this.db.pool,actor,task);
  }

  async cancel(actor: Actor, id: string): Promise<BulkTask> {
    return this.db.transaction(async tx => {
      const task = await this.ownTask(tx.client,actor,id,true);
      await requireLiveMutationToken(tx.client,actor);
      await this.requireChange(actor,tx.client);
      const cancelled = task.state === 'queued' || task.state === 'running' ? await this.complete(tx,task,'cancelled') : task;
      return this.report(tx.client,actor,cancelled);
    });
  }

  private async ownTask(client: Pick<PoolClient,'query'>, actor: Actor, id: string, lock = false) {
    const {rows:[task]} = await client.query<TaskRow>(
      `SELECT * FROM bulk_tasks WHERE id=$1 AND actor_id=$2 AND ($3::uuid IS NULL OR credential->>'tokenId'=$3::text)
       ${lock ? 'FOR UPDATE' : ''}`,[id,actor.id,actor.token?.id ?? null],
    );
    if (!task) throw missing();
    return task;
  }

  private async report(client: Pick<PoolClient,'query'>, actor: Actor, task: TaskRow): Promise<BulkTask> {
    if (!task.processed) return accepted(task);
    const visible = visibleIssues(this.access,actor,true);
    const id = '$' + (visible.values.length+1);
    const processed = '$' + (visible.values.length+2);
    const {rows} = await client.query<{index:number; key:string|null; errorCode:string|null}>(
      `WITH result AS MATERIALIZED (
         SELECT item_index,issue_id,error_code FROM bulk_task_items WHERE task_id=${id} AND item_index<${processed}
       ), allowed AS (
         SELECT id,project_id,number FROM (${visible.sql}) i WHERE id=ANY(ARRAY(SELECT issue_id FROM result))
       )
       SELECT b.item_index AS index,p.key || '-' || i.number AS key,
         CASE WHEN i.id IS NULL AND b.issue_id IS NOT NULL THEN 'NOT_FOUND' ELSE b.error_code END AS "errorCode"
       FROM result b LEFT JOIN allowed i ON i.id=b.issue_id
       LEFT JOIN projects p ON p.id=i.project_id ORDER BY b.item_index`,
      [...visible.values,task.id,task.processed],
    );
    return {...accepted(task),results:rows.map(({index,key,errorCode}) => ({
      index,...(key && {key}),...(errorCode && {errorCode}),
    }))};
  }

  async requireChange(actor: Actor, client: Pick<PoolClient,'query'> = this.db.pool) {
    if (!await this.access.can(actor,'permission-directory.bulk.change',undefined,client))
      throw new ApiError(403,'FORBIDDEN','Bulk change permission required');
  }

  async requireNotifications(tx: Transaction, actor: Actor, projectId: string, notify: boolean, issueId?: string) {
    if (!notify) await this.access.requireProject(actor,'bulk.silent',projectId,tx.client,issueId);
  }

  private async requireSilentAdmission(tx: Transaction, actor: Actor, ids: string[], candidates: string[]) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    const denied = () => new ApiError(403,'FORBIDDEN','Permission to suppress bulk notifications is required');
    if (!await this.selection.canSilenceIssues(actor,ids,tx.client)) throw denied();
    if (!candidates.length) return;
    const visible = this.access.accessibleProjects(actor,'project.view','read');
    const allowed = this.access.accessibleProjects(actor,'bulk.silent');
    const values = [...visible.values];
    const allowedSql = allowed.sql.replace(/\$(\d+)/g, (_,index: string) => '$'+(values.length+Number(index)));
    values.push(...allowed.values);
    const {rows:[result]} = await tx.client.query<{allowed:boolean}>(
      `WITH selected AS (
         SELECT id FROM (${visible.sql}) p WHERE id=ANY($${values.length+1}::uuid[])
       ), grants AS (
         SELECT id FROM (${allowedSql}) p WHERE id=ANY(ARRAY(SELECT id FROM selected))
       )
       SELECT NOT EXISTS (SELECT id FROM selected EXCEPT SELECT id FROM grants) AS allowed`,
      [...values,[...new Set(candidates)]],
    );
    if (!result?.allowed) throw denied();
  }

  async complete(tx: Transaction, task: TaskRow, state: 'completed'|'cancelled'|'failed') {
    const {rows:[finished]} = await tx.client.query<TaskRow>(
      'UPDATE bulk_tasks SET state=$2,operation=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *',[task.id,state],
    );
    const {rows} = await tx.client.query<{project_id:string}>(
      `SELECT DISTINCT (ev.value->'payload'->>'projectId') AS project_id
       FROM bulk_task_items b CROSS JOIN LATERAL jsonb_array_elements(b.events) ev
       WHERE b.task_id=$1 AND ev.value->'payload'->>'projectId' IS NOT NULL ORDER BY project_id`,
      [task.id],
    );
    tx.publish({type:'bulk.completed',payload:{
      taskId:task.id,actorId:task.actor_id,notify:task.notify,kind:task.kind,projectIds:rows.map(row => row.project_id),
    }});
    return finished!;
  }

  async recordItem(tx: Transaction, task: TaskRow, result: IssueTransferItemResult, target?: BulkTarget) {
    if (task.kind === 'create' && !target && !result.errorCode) {
      // An interrupted HTTP request cannot resume its unpublished input.
      await tx.client.query(
        'UPDATE bulk_task_items SET error_code=$3 WHERE task_id=$1 AND item_index>=$2',
        [task.id,task.processed,createInterrupted],
      );
      await tx.client.query('UPDATE bulk_tasks SET processed=total WHERE id=$1',[task.id]);
      await this.complete(tx,task,'failed');
      return;
    }

    const {rows:[updated]} = await tx.client.query<TaskRow>(
      `WITH recorded AS (
         UPDATE bulk_task_items SET error_code=$3,events=$4,
           issue_id=coalesce($5,issue_id),project_id=coalesce($6,project_id),
           writer_xid=CASE WHEN $3::text IS NULL THEN pg_current_xact_id() END
         WHERE task_id=$1 AND item_index=$2
       )
       UPDATE bulk_tasks SET state='running',processed=processed+1,succeeded=succeeded+$7,
         updated_at=clock_timestamp(),attempts=0,
         ready_at=CASE WHEN kind='create' THEN ${creationLease} ELSE ready_at END
       WHERE id=$1 RETURNING *`,
      [task.id,task.processed,result.errorCode ?? null,JSON.stringify(result.events),target?.id ?? null,target?.projectId ?? null,
        Number(!result.errorCode)],
    );
    if (updated!.processed === updated!.total) await this.complete(tx,updated!,'completed');
  }

  async apply(tx: Transaction, task: TaskRow, apply: ApplyBulkOperation) {
    if (task.kind === 'create') return;
    const {rows:[item]} = await tx.client.query<TaskItem>(
      'SELECT issue_id,project_id FROM bulk_task_items WHERE task_id=$1 AND item_index=$2',
      [task.id,task.processed],
    );
    if (!item?.issue_id || !item.project_id) throw missing();
    const actor = await currentQueuedActor(tx.client,task.actor_id,item.project_id,task.credential);
    if (!actor) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    await this.requireChange(actor,tx.client);
    const target = {id:item.issue_id,projectId:item.project_id};
    await requireLiveMutationToken(tx.client,actor,target.projectId);
    await this.requireNotifications(tx,actor,target.projectId,task.notify,target.id);
    await apply(tx,actor,target,task.operation!,task.notify);
  }
}
