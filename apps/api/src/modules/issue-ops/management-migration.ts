import {Controller, Get, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {idSchema, pageResultSchema, pageSchema, projectManagementMigrationInputSchema, projectManagementMigrationSchema,
  type Actor, type ProjectManagementMigration, type ProjectManagementMigrationInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, wakeWorkOnCommit, type ActorRequest, type Transaction} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {fairQueueCtes} from '../../core/fair-queue';
import {attemptIssueTransfer, readyIssueTransfer, retryIssueTransfer, withReadyIssueTransfer} from '../../core/issue-transfer';
import {queryPage} from '../../core/pagination';
import {currentQueuedActor, queueCredential, type QueuedCredential} from '../../core/queued-actor';
import {requireLiveMutationToken} from '../../core/token-admission';
import {TransferWorker} from '../../core/transfer-worker';
import {ProjectManagementBatch} from './management-batch';

type Connection = Pick<PoolClient,'query'>;
type Mapping = Record<string,string>;
type SecurityMapping = Record<string,string|null>;
type Job = ProjectManagementMigration & {createdAt:Date};
type Run = Job & {
  projectId:string; actorId:string|null; credential:QueuedCredential; lastNumber:number; snapshotLastNumber:number;
  typeMappings:Mapping; securityMappings:SecurityMapping;
  attempts:number; readyAt:string;
};
type IssueType = {id:string;catalogueId:string;name:string;level:number;used:boolean};
const columns = (name:string) => `${name}.id,${name}.target_project_id AS "targetProjectId",${name}.processed,${name}.total,${name}.state,
  ${name}.error_code AS "errorCode",${name}.created_at AS "createdAt"`;
const live = 'i.deleted_at IS NULL AND i.archived_at IS NULL';
const empty = z.object({}).strict();
const migrationTable = 'project_management_migrations';
const migrationOwners = 'project_management_migration_owners';
// Each project takes its turn: a long migration does not hold back another project's. A claimed
// project stays locked for its batch, so replicas migrate different projects at the same time.
const nextMigration = fairQueueCtes({table:migrationTable,owners:migrationOwners,ownerColumn:'project_id',
  dispatchSequence:'project_management_migration_dispatch_seq',ready:'j.'+readyIssueTransfer,orderBy:'j.created_at,j.id',
  skipLockedOwner:true});
const batchFailure = 'PROJECT_MIGRATION_BATCH_FAILED';
const issuesPerBatch = 128;
const conflict = () => new ApiError(409,'CONFLICT','A migration is already running for this project');
const missing = () => new ApiError(404,'NOT_FOUND','Project migration not found');
const lockEnqueue = (client:Connection, projectId:string) => client.query(
  "SELECT pg_advisory_xact_lock(hashtextextended('taskcup.project.management:' || $1::uuid::text,0))",[projectId]);
const permissionsChanged = () => new ApiError(403,'FORBIDDEN','Migration permissions have changed');
const typeRequired = () => new ApiError(409,'PROJECT_MIGRATION_TYPE_REQUIRED','Map source work types to compatible destination work types');
const securityRequired = () => new ApiError(409,'PROJECT_MIGRATION_SECURITY_REQUIRED','Map all occupied security levels from the source project');
const present = ({createdAt: _createdAt,...job}:Job):ProjectManagementMigration => job;

async function permitted(access:AccessService, client:Connection, actor:Actor, sourceId:string, targetId:string) {
  for (const id of [sourceId,targetId]) {
    if (!await access.can(actor,'project.view',{projectId:id},client))
      throw new ApiError(404,'NOT_FOUND','Project not found');
  }
  await access.requireProject(actor,'projects.migration',sourceId,client);
  await access.requireProject(actor,'issue-ops.move',sourceId,client);
  await access.requireProject(actor,'issue.edit',sourceId,client);
  await access.requireProject(actor,'issue.create',targetId,client);
  await access.requireProject(actor,'issue.view',targetId,client);
  if (!await access.canViewAllProjectIssues(actor,sourceId,client)) throw permissionsChanged();
  const {rows} = await client.query<{id:string;management:string}>(
    'SELECT id,management FROM projects WHERE id=ANY($1::uuid[])',[[sourceId,targetId]]);
  if (rows.find(item=>item.id===sourceId)?.management!=='team' || rows.find(item=>item.id===targetId)?.management!=='company')
    throw new ApiError(400,'INVALID_INPUT','Choose a source project with project-local configuration and a destination project with shared configuration');
}

async function typeMappings(client:Connection, sourceId:string, targetId:string, requested:Mapping) {
  const {rows:source} = await client.query<IssueType>(`SELECT t.id,t.catalogue_id AS "catalogueId",t.name,t.hierarchy_level AS level,
    EXISTS(SELECT FROM issues i WHERE i.project_id=$1 AND i.type_id=t.id AND ${live}) AS used
    FROM issue_types t WHERE t.project_id=$1`,[sourceId]);
  const {rows:target} = await client.query<IssueType>(`SELECT id,catalogue_id AS "catalogueId",name,hierarchy_level AS level
    FROM issue_types WHERE project_id=$1 AND available`,[targetId]);
  const key = (value:string) => value.toLowerCase();
  const provided = new Map(Object.entries(requested).map(([id,targetId])=>[key(id),key(targetId)]));
  const mapped:Mapping = {};
  for (const type of source) {
    const selected = provided.get(type.catalogueId) ?? provided.get(type.id);
    const destination = selected ? target.find(item=>item.catalogueId===selected || item.id===selected)
      : target.find(item=>item.catalogueId===type.catalogueId || (key(item.name)===key(type.name) && item.level===type.level));
    if (!destination || destination.level!==type.level) {
      if (selected || type.used) throw typeRequired();
      continue;
    }
    mapped[type.catalogueId] = destination.id;
    provided.delete(type.catalogueId);
    provided.delete(type.id);
  }
  if (provided.size) throw typeRequired();
  return mapped;
}

async function securityMappings(client:Connection, access:AccessService, actor:Actor, sourceId:string, targetId:string,
  requested:SecurityMapping) {
  const {rows:source} = await client.query<{id:string;name:string;principals:string[]}>(`SELECT l.id,l.name,l.principals
    FROM permission_levels l WHERE l.project_id=$1 AND EXISTS (SELECT FROM issues i WHERE i.project_id=$1 AND ${live}
      AND i.security_level_id=l.id)`,[sourceId]);
  if (!source.length && !Object.keys(requested).length) return {};
  await access.requireProject(actor,'permissions.security',sourceId,client);
  await access.requireProject(actor,'permissions.security',targetId,client);
  const {rows:target} = await client.query<{id:string;name:string;principals:string[]}>(`SELECT id,name,principals
    FROM permission_levels WHERE project_id=$1 AND NOT retiring AND principals && permission_subjects($2,project_id,$3)`,[targetId,actor.id,actor.sysadmin]);
  const provided = new Map(Object.entries(requested).map(([id,value])=>[id.toLowerCase(),value?.toLowerCase() ?? null]));
  const mappings:SecurityMapping = {};
  for (const level of source) {
    const explicit = provided.get(level.id);
    if (explicit===null) { mappings[level.id] = null; provided.delete(level.id); continue; }
    const destination = explicit === undefined ? target.find(item=>item.name===level.name &&
      item.principals.length===level.principals.length && item.principals.every(principal=>level.principals.includes(principal)))
      : target.find(item=>item.id===explicit);
    if (!destination) throw securityRequired();
    mappings[level.id] = destination.id;
    provided.delete(level.id);
  }
  if (provided.size) throw securityRequired();
  return mappings;
}

@Injectable()
export class ProjectManagementMigrations {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  enqueue(actor:Actor, projectId:string, input:ProjectManagementMigrationInput) {
    return this.db.transaction(async ({client}) => {
      const target = input.targetProjectId.toLowerCase();
      if (projectId===target) throw new ApiError(400,'INVALID_INPUT','Choose a different destination project');
      await lockEnqueue(client,projectId);
      await lockIssueConfiguration(client);
      const projects = [projectId,target].sort();
      for (const id of projects) await lockProjectIssueConfiguration(client,id);
      await this.access.lockPermissionChanges(client,'shared');
      for (const id of projects) await this.access.lockProjectArchive(client,id,'shared');
      await permitted(this.access,client,actor,projectId,target);
      await requireLiveMutationToken(client,actor,projectId);
      await requireLiveMutationToken(client,actor,target);
      const types = await typeMappings(client,projectId,target,input.typeMappings ?? {});
      const levels = await securityMappings(client,this.access,actor,projectId,target,input.securityLevelMappings ?? {});
      const {rows:[job]} = await client.query<Job>(`INSERT INTO project_management_migrations AS j(
        project_id,target_project_id,actor_id,credential,type_mappings,security_mappings,snapshot_last_number,total)
        SELECT $1,$2,$3,$4,$5,$6,coalesce(max(i.number),0),count(*)::int FROM issues i WHERE i.project_id=$1 AND ${live}
        ON CONFLICT DO NOTHING RETURNING ${columns('j')}`,[projectId,target,actor.id,queueCredential(actor),types,levels]);
      if (!job) throw conflict();
      await client.query(`INSERT INTO ${migrationOwners}(project_id) VALUES($1) ON CONFLICT DO NOTHING`,[projectId]);
      wakeWorkOnCommit(client, migrationTable);
      return present(job);
    });
  }

  list(actor:Actor, projectId:string, input:unknown) {
    const visible = this.access.accessibleProjects(actor,'project.view');
    return queryPage<Job>(this.db,{sql:`SELECT ${columns('j')} FROM project_management_migrations j
      JOIN (${visible.sql}) target ON target.id=j.target_project_id WHERE j.project_id=$4`,values:[...visible.values,projectId]},
      parse(pageSchema,input),{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id'}}).then(page=>({...page,items:page.items.map(present)}));
  }

  async get(actor:Actor, projectId:string, id:string) {
    const visible = this.access.accessibleProjects(actor,'project.view');
    const {rows:[job]} = await this.db.pool.query<Job>(`SELECT ${columns('j')} FROM project_management_migrations j
      JOIN (${visible.sql}) target ON target.id=j.target_project_id WHERE j.project_id=$4 AND j.id=$5`,[...visible.values,projectId,id]);
    if (!job) throw missing();
    return present(job);
  }

  retry(actor:Actor, projectId:string, id:string) {
    return this.db.transaction(async ({client}) => {
      await lockEnqueue(client,projectId);
      const {rows:[job]} = await client.query<Job>(`SELECT ${columns('j')} FROM project_management_migrations j
        WHERE j.project_id=$1 AND j.id=$2 FOR UPDATE`,[projectId,id]);
      if (!job) throw missing();
      await permitted(this.access,client,actor,projectId,job.targetProjectId);
      if (job.state!=='failed') throw conflict();
      if ((await client.query(`SELECT FROM project_management_migrations WHERE project_id=$1 AND state IN ('queued','running')`,[projectId])).rowCount)
        throw conflict();
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[updated]} = await client.query<Job>(`UPDATE project_management_migrations j SET state='queued',error_code=NULL,
        actor_id=$2,credential=$3,attempts=0,ready_at=now() WHERE id=$1 RETURNING ${columns('j')}`,[id,actor.id,queueCredential(actor)]);
      wakeWorkOnCommit(client, migrationTable);
      return present(updated!);
    });
  }
}

@Injectable()
export class ProjectManagementMigrationWorker extends TransferWorker {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(ProjectManagementBatch) private readonly batch:ProjectManagementBatch) {
    super({busyMs:5,idleMs:200,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:migrationTable}});
  }

  protected async transferBatch(size = issuesPerBatch) {
    let claimed:Run|undefined;
    return withReadyIssueTransfer(this.db,migrationTable,null,async tx => {
      const {client} = tx;
      claimed = undefined;
      const {rows:[job]} = await client.query<Run>(`WITH ${nextMigration}
        SELECT ${columns('j')},j.project_id AS "projectId",j.actor_id AS "actorId",
        j.credential,j.last_number AS "lastNumber",j.snapshot_last_number AS "snapshotLastNumber",j.attempts,j.ready_at::text AS "readyAt",
        j.type_mappings AS "typeMappings",j.security_mappings AS "securityMappings" FROM next j`);
      if (!job) return false;
      claimed = job;
      const attempt = await attemptIssueTransfer(this.db,tx,attemptTx => this.advance(attemptTx,job,size),{lockMs:300,statementMs:2500});
      if (attempt.ok) attempt.events.forEach(event => tx.publish(event));
      else {
        // A rejected request (the actor lost access, a project left) stops the job; anything else is retried.
        const terminal = attempt.inputStatus !== undefined;
        await retryIssueTransfer(client,migrationTable,job.id,30,{attempt:7,terminal,
          errorCode:terminal && attempt.inputCode ? attempt.inputCode : batchFailure});
      }
      return true;
    }, true, false, 'TRUE', undefined, this.limitIdle).catch(error => {
      if (!claimed) throw error;
      return this.recordInterruptedBatch(claimed);
    });
  }

  private async advance(tx:Transaction, job:Run, size:number) {
    const {client} = tx;
    const {id,projectId,targetProjectId} = job;
    await lockIssueConfiguration(client);
    const projects = [projectId,targetProjectId].sort();
    for (const id of projects) await lockProjectIssueConfiguration(client,id);
    await this.access.lockPermissionChanges(client,'shared');
    for (const id of projects) await this.access.lockProjectArchive(client,id,'shared');
    const actor = job.actorId && await currentQueuedActor(client,job.actorId,projectId,job.credential);
    if (!actor) throw permissionsChanged();
    await permitted(this.access,client,actor,projectId,targetProjectId);
    const moved = await this.batch.move(tx,actor,job,size);
    if (!moved) {
      await client.query("UPDATE project_management_migrations SET state='completed',error_code=NULL WHERE id=$1",[id]);
      tx.publish({type:'projects.migration.completed',payload:{projectId,targetProjectId,projectIds:[projectId,targetProjectId],actorId:actor.id,jobId:id,count:job.processed}});
      return;
    }
    await client.query(`UPDATE project_management_migrations SET state='running',last_number=$2,processed=processed+$3,
      total=greatest(processed+$3,total+$4),attempts=0,error_code=NULL WHERE id=$1`,
      [id,moved.cursor,moved.count,moved.includedNewChildren]);
  }

  private recordInterruptedBatch(job: Run) {
    // A disconnected transaction loses its savepoint along with the write.
    // Defer the attempt only if no other replica has advanced or retried it.
    return this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query(`SELECT id FROM ${migrationTable} WHERE id=$1 AND ${readyIssueTransfer}
        AND attempts=$2 AND ready_at=$3::timestamptz AND processed=$4 FOR UPDATE SKIP LOCKED`,
        [job.id,job.attempts,job.readyAt,job.processed]);
      if (rowCount) await retryIssueTransfer(client,migrationTable,job.id,30,{attempt:7,errorCode:batchFailure});
      return true;
    });
  }
}

@Controller('projects/:projectId/management-migrations')
@Require('projects.migration','projectId')
export class ProjectManagementMigrationController {
  constructor(@Inject(ProjectManagementMigrations) private readonly migrations:ProjectManagementMigrations) {}

  @Post()
  @HttpCode(202)
  @ApiResponse(projectManagementMigrationSchema)
  enqueue(@Req() req:ActorRequest,@ApiBody(projectManagementMigrationInputSchema) body:unknown) {
    return this.migrations.enqueue(req.actor,req.scope!.projectId!,parse(projectManagementMigrationInputSchema,body));
  }

  @Get()
  @ApiResponse(pageResultSchema(projectManagementMigrationSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.migrations.list(req.actor,req.scope!.projectId!,query);
  }

  @Get(':migrationId')
  @UnscopedParams('migrationId')
  @ApiResponse(projectManagementMigrationSchema)
  get(@Req() req:ActorRequest,@ApiParam('migrationId',idSchema) id:unknown) {
    return this.migrations.get(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Post(':migrationId/retry')
  @UnscopedParams('migrationId')
  @HttpCode(200)
  @ApiResponse(projectManagementMigrationSchema)
  retry(@Req() req:ActorRequest,@ApiParam('migrationId',idSchema) id:unknown,@ApiBody(empty.optional()) body:unknown) {
    parse(empty.optional(),body);
    return this.migrations.retry(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }
}
