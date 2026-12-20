import { Inject, Injectable } from '@nestjs/common';
import { localizationText, type Actor, type SiteProjectArchive, type SiteProjectUserMapping, type WorkflowScheme } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { assertWorkflowNotMigrating, lockIssueConfiguration, lockProjectIssueConfiguration } from '../../core/issue-configuration';
import { IssueTransferWorker } from '../../core/issue-transfer';
import { validatePrincipals } from '../../core/permission-principals';
import { lockPermissionSnapshot, readPermissionEpoch } from '../../core/permission-snapshot';
import { currentQueuedActor, type QueuedCredential } from '../../core/queued-actor';
import { positiveSetting, requireLiveMutationToken } from '../../core/token-admission';
import { IssueAttachments, Issues, IssueStatusChanges, recordImportedIssueHistory, registerIssueExtension } from '../issues';
import { accountSessionProof } from '../sessions';
import { WorkflowPublication } from '../workflow';
import { closedValueConflicts, installClosedFields, type ClosedFieldPlan } from './closed-fields';
import { awaitConfirmation } from '../customfields';
import { projectTransferContext, requireProjectImportCoverage } from './project-workflow';
import { finalizeStreamedProject, initializeStreamedProject, installStreamBatch, type ProjectTransferMapping } from './project-stream-install';
import { installProjectArchivePeople, mayManageArchivePeople } from './project-stream-people';

export const projectImportColumns = 'id,configuration_entry AS source,state,processed,total,error_code AS "errorCode"';
registerIssueExtension({
  key:'siteProjectImport',
  history:{
    labelKey:'site-export.project.imported',
    format:(values,{actor})=>{
      const imported = localizationText(actor.language ?? 'en', 'site-export.project.importedValue')!;
      return values.map(value=>value===true ? imported : null);
    },
  },
});
type LegacySetup = {stage:'initialize';closedFields?:ClosedFieldPlan[];securityLevels?:SiteProjectArchive['securityLevels']};
type StreamSetup = {stage:'initialize';uploadId:string;mappings:ProjectTransferMapping[];closedFields?:ClosedFieldPlan[];people?:SiteProjectUserMapping[];
  requiresUserManagement?:boolean;recount?:boolean};
type StreamBatch = {stage:'records';uploadId:string;kind:'issue';typeIds:string[]} |
  {stage:'records';uploadId:string;kind:'relations'} | {stage:'records';uploadId:string;kind:'attachment'};
export type ImportMove = {projectId:string} & (LegacySetup | StreamSetup | StreamBatch |
  {stage:'legacy'} | {stage:'rollback';failure:string});
type StoredJob = {
  credential:QueuedCredential;revision:string;installed_revision:string|null;workflow:WorkflowScheme;processed:number;total:number;
};
type Workspace = {saved_workflow:WorkflowScheme;saved_counter:number;saved_catalogue:Record<string,unknown>};

type RejectionCode = 'SITE_PROJECT_IMPORT_AUTH' | 'SITE_PROJECT_IMPORT_FIELD_CLOSED' | 'SITE_PROJECT_IMPORT_STALE' | 'SITE_PROJECT_IMPORT_BATCH_FAILED';
class ImportRejected extends ApiError {
  constructor(reason: RejectionCode) { super(409, reason, 'The project import cannot continue'); }
}
// What these find out halfway leaves nothing of the import behind.
const undone = new Set<string>(['SITE_PROJECT_IMPORT_AUTH','SITE_PROJECT_IMPORT_FIELD_CLOSED'] satisfies RejectionCode[]);
const denied = () => new ImportRejected('SITE_PROJECT_IMPORT_AUTH');
const stale = () => new ImportRejected('SITE_PROJECT_IMPORT_STALE');

@Injectable()
export class ProjectTransferWorker extends IssueTransferWorker<ImportMove> {
  constructor(
    @Inject(Database) db:Database,
    @Inject(AccessService) access:AccessService,
    @Inject(WorkflowPublication) workflows:WorkflowPublication,
    @Inject(Issues) issues:Issues,
    @Inject(IssueStatusChanges) statuses:IssueStatusChanges,
    @Inject(IssueAttachments) attachments:IssueAttachments,
  ) {
    super(db,{
      table:'site_export_project_imports',lock:null,
      touches:['issues','issue_history','issue_comments','worklog_entries','customfield_values','query_document_issue_rows'],
      fairness:{owners:'site_export_project_lanes',ownerColumn:'project_id',ownerKey:'project_id',
        dispatchSequence:'site_export_project_lane_dispatch'},
      errorCode:'SITE_PROJECT_IMPORT_BATCH_FAILED',batchSize:20,batchIntervalMs:16,
      transactionTimeoutMs:positiveSetting('SITE_PROJECT_IMPORT_TRANSACTION_TIMEOUT_MS',45000),
      permanentFailure:({inputCode})=>inputCode?.startsWith('SITE_PROJECT_IMPORT_') ? inputCode :
        inputCode ? 'SITE_PROJECT_IMPORT_BATCH_FAILED' : undefined,
      failed:async (client,job,{inputCode})=>{
        const setup = job.moves[0];
        if (inputCode && undone.has(inputCode) && setup?.stage==='initialize') {
          // The worker has already rolled back the rejected attempt, including its cursor and events.
          await client.query(`UPDATE site_export_project_imports SET state='running',attempts=0,error_code=NULL,
            ready_at=clock_timestamp(),step=0,cursor=NULL,
            moves=jsonb_build_array(jsonb_build_object('projectId',$2::uuid,'stage','rollback','failure',$3::text))
            WHERE id=$1 AND installed_revision IS NOT NULL`,[job.id,setup.projectId,inputCode]);
        }
      },
      moveBatch:async (tx,job,move,size)=>{
        const {client} = tx;
        const {projectId,stage} = move;
        if (stage==='initialize') await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,projectId,'write');
        if (stage==='rollback') return rollbackProject(tx,workflows,attachments,issues,projectId,job.id,move.failure,size);
        const stored = await storedJob(client,job.id);
        const {actor,mayManagePeople,confirmAuthors} = await checkedActor(client,access,job.actor_id,projectId,
          job.event.type==='site-export.project.imported' && job.event.payload.mode==='project',stored,job.id,job.moves[0]);
        if (stage==='initialize') {
          await initialize(tx,access,workflows,actor,move,job.id,stored,mayManagePeople);
          await confirmAuthors();
          return [];
        }
        if ((await projectTransferContext(client,projectId)).revision!==stored.installed_revision) throw stale();
        if (stage==='legacy') return installLegacyBatch(tx,statuses,actor,projectId,job.id,job.cursor,size);
        const limit = move.kind==='attachment' ? 1 : size*10;
        const ids = await installStreamBatch(tx,access,statuses,attachments,actor,projectId,move.uploadId,job.id,job.cursor,move,limit);
        await confirmAuthors();
        return {ids,processed:ids.length,hasMore:ids.length===limit};
      },
      finish:async (tx,job)=>{
        const {client} = tx;
        const setup = job.moves[0];
        if (!setup || setup.stage!=='initialize') throw stale();
        const {projectId} = setup;
        await lockProjectIssueConfiguration(client,projectId,'write');
        const stored = await storedJob(client,job.id);
        const workspace = await client.query('SELECT 1 FROM site_export_project_import_workspace WHERE job_id=$1',[job.id]);
        if (!workspace.rowCount && stored.installed_revision) return;
        await access.lockPermissionChanges(client,'shared');
        const {actor,confirmAuthors} = await checkedActor(client,access,job.actor_id,projectId,
          job.event.type==='site-export.project.imported' && job.event.payload.mode==='project',stored,job.id,setup);
        if ((await projectTransferContext(client,projectId)).revision!==stored.installed_revision) throw stale();
        if (stored.processed!==stored.total) throw new ImportRejected('SITE_PROJECT_IMPORT_BATCH_FAILED');
        if ('uploadId' in setup) await finalizeStreamedProject(tx,access,actor,projectId,setup.uploadId,job.id);
        await client.query(`UPDATE issue_counters SET last_number=greatest(last_number,
          coalesce((SELECT max(number) FROM issues WHERE project_id=$1),0)) WHERE project_id=$1`,[projectId]);
        await client.query('DELETE FROM site_export_project_import_workspace WHERE job_id=$1',[job.id]);
        await client.query("UPDATE site_export_project_imports SET credential='{}',workflow='{}' WHERE id=$1",[job.id]);
        await confirmAuthors();
      },
    });
  }
}

async function storedJob(client:PoolClient,id:string) {
  const {rows:[stored]} = await client.query<StoredJob>(`SELECT credential,revision,installed_revision,workflow,processed,total
    FROM site_export_project_imports WHERE id=$1`,[id]);
  if (!stored) throw stale();
  return stored;
}

async function checkedActor(client:PoolClient,access:AccessService,userId:string,projectId:string,withIssues:boolean,stored:StoredJob,
  jobId:string,setup:ImportMove | undefined) {
  const stream = setup?.stage==='initialize' && 'uploadId' in setup ? setup : undefined;
  const authorEpoch = stream && stream.requiresUserManagement!==false ? await readPermissionEpoch(client) : undefined;
  const actor = await currentQueuedActor(client,userId,projectId,stored.credential);
  if (!actor || (!actor.token && !await accountSessionProof(client,actor))) throw denied();
  const mayManagePeople = stream ? await checkArchiveAuthorAccess(client,access,actor,jobId,stream,!!stored.installed_revision) : false;
  try {
    await requireLiveMutationToken(client,actor,projectId);
    await access.requireProject(actor,'site-export.project.manage',projectId,client,undefined,'write');
    await access.requireProject(actor,'workflow.manage',projectId,client,undefined,'write');
    if (withIssues) {
      await access.requireProject(actor,'issue.create',projectId,client,undefined,'write');
      await access.requireProject(actor,'issue.transition',projectId,client,undefined,'write');
    }
    if (!stored.installed_revision) await requireProjectImportCoverage(client,access,actor,projectId);
  } catch (error) {
    if (error instanceof ApiError && error.getStatus()<500) throw denied();
    throw error;
  }
  return {actor,mayManagePeople,async confirmAuthors() {
    if (!stream || !mayManagePeople) return;
    // Take both fences after staging. If a writer already holds either one,
    // release this portion's locks and let the scheduler retry it.
    if (await lockPermissionSnapshot(client,'nowait')===authorEpoch) return;
    const current = await currentQueuedActor(client,userId,projectId,stored.credential);
    if (!current) throw denied();
    await checkArchiveAuthorAccess(client,access,current,jobId,stream,true);
  }};
}

async function checkArchiveAuthorAccess(client:PoolClient,access:AccessService,actor:Actor,jobId:string,setup:StreamSetup,installed:boolean) {
  if (setup.requiresUserManagement===false) return false;
  if (await mayManageArchivePeople(client,access,actor)) return true;
  if (setup.requiresUserManagement ?? await legacyForeignAuthors(client,jobId,actor.id,setup,installed)) throw denied();
  return false;
}

async function legacyForeignAuthors(client:PoolClient,jobId:string,actorId:string,setup:StreamSetup,installed:boolean) {
  if (setup.people?.some(mapping=>mapping.choice==='existing' && mapping.userId!==actorId)) return true;
  if (!installed) return false;
  // Earlier releases inserted the aliases and new inactive authors in the same transaction.
  return !!(await client.query(`
    SELECT FROM site_export_project_import_people p JOIN users u ON u.id=p.destination
    WHERE p.job_id=$1 AND u.id<>$2 AND (
      u.active OR u.xmin<>p.xmin OR u.email<>'project-import-'||u.id::text||'@taskcup.invalid'
    ) LIMIT 1`,[jobId,actorId])).rowCount;
}

async function initialize(tx:Transaction,access:AccessService,workflows:WorkflowPublication,actor:Actor,
  move:{projectId:string}&(LegacySetup|StreamSetup),jobId:string,stored:StoredJob,mayManagePeople:boolean) {
  const {client} = tx;
  const {projectId} = move;
  await access.lockPermissionChanges(client,'shared');
  const configuration = await projectTransferContext(client,projectId);
  if (configuration.revision!==stored.revision || configuration.draft || configuration.shared ||
      (await client.query('SELECT 1 FROM issues WHERE project_id=$1 LIMIT 1',[projectId])).rowCount) throw stale();
  await assertWorkflowNotMigrating(client,projectId);
  await snapshotProject(tx,projectId,jobId,configuration.live,configuration.version);
  if ('uploadId' in move && (await closedValueConflicts(client,projectId,move.uploadId)).length)
    throw new ImportRejected('SITE_PROJECT_IMPORT_FIELD_CLOSED');
  const closedFields = move.closedFields ?? [];
  if (closedFields.length) {
    await access.requireProject(actor,'customfields.manage',projectId,client,undefined,'write');
    await installClosedFields(tx,projectId,closedFields);
  }
  const draft = await workflows.save(actor,projectId,{version:configuration.version,scheme:stored.workflow});
  const published = await workflows.publish(actor,projectId,{version:draft.version},{publishEvent:false});
  if ('uploadId' in move) {
    await installProjectArchivePeople(client,move.uploadId,jobId,actor.id,move.people ?? [],mayManagePeople);
    await initializeStreamedProject(tx,access,actor,projectId,move.uploadId,jobId,move.mappings);
    if (move.recount) await client.query(`UPDATE site_export_project_imports SET total=(
      SELECT count(*) FROM site_export_project_upload_records WHERE upload_id=$2 AND record->>'kind' IN
        ('issue','comment','worklog','estimate','componentLink','versionLink','link','fieldValue','history','watcher','vote','attachment')
    ) WHERE id=$1`,[jobId,move.uploadId]);
  } else if (move.securityLevels?.length) {
    await access.requireProject(actor,'permissions.security',projectId,client,undefined,'write');
    for (const level of move.securityLevels) {
      await validatePrincipals(client,level.principals,true);
      const {rows:[target]} = await client.query<{id:string}>(`
        INSERT INTO permission_levels(project_id,name,principals) VALUES($1,$2,$3)
        ON CONFLICT(project_id,name) WHERE NOT retiring DO UPDATE SET principals=excluded.principals RETURNING id`,
      [projectId,level.name,level.principals]);
      await client.query('INSERT INTO site_export_project_import_refs VALUES($1,\'securityLevelId\',$2,$3)',[jobId,level.id,target!.id]);
    }
  }
  await client.query(`INSERT INTO site_export_project_import_refs SELECT $1,'closedField',id,target
    FROM jsonb_to_recordset($2::jsonb) f(id uuid,target uuid)`,[jobId,JSON.stringify(closedFields)]);
  const installed = await projectTransferContext(client,projectId);
  await client.query(`UPDATE site_export_project_imports SET installed_revision=$2,
    event=jsonb_set(event,'{payload,version}',to_jsonb($3::int)) WHERE id=$1`,[jobId,installed.revision,published.version]);
}

async function installLegacyBatch(tx:Transaction,statuses:IssueStatusChanges,actor:Actor,projectId:string,id:string,cursor:string|null,size:number) {
  const {client} = tx;
  const {rows} = await client.query<{id:string}>(`SELECT id FROM site_export_project_import_items
    WHERE job_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`,[id,cursor,size]);
  const batch = rows.map(row=>row.id);
  if (!batch.length) return batch;
  await client.query(`CREATE TEMP TABLE transfer_legacy ON COMMIT DROP AS
    SELECT m.id AS item_id,gen_random_uuid() AS issue_id,m.source_number,i.* FROM site_export_project_import_items m
    CROSS JOIN LATERAL jsonb_to_record(m.input) i(title text,description text,"typeId" uuid,"statusId" uuid,"priorityId" uuid,
      labels text[],"dueDate" date,"parentNumber" int,"securityLevelId" uuid)
    WHERE m.job_id=$1 AND m.id=ANY($2::uuid[])`,[id,batch]);
  const placed = await statuses.restoreInitialIssues(tx,`
    SELECT i.issue_id,$1,i.source_number,i.title,i.description,i."typeId",i."statusId",i."priorityId",
      $2,NULL,i.labels,i."dueDate",coalesce(local_parent.issue_id,parent.issue_id),level.destination,
      now(),now(),NULL,NULL,NULL,NULL,true,NULL
    FROM transfer_legacy i LEFT JOIN transfer_legacy local_parent ON local_parent.source_number=i."parentNumber"
    LEFT JOIN site_export_project_import_items parent ON parent.job_id=$3 AND parent.source_number=i."parentNumber"
    LEFT JOIN site_export_project_import_refs level ON level.job_id=$3 AND level.kind='securityLevelId' AND level.source=i."securityLevelId"
    WHERE (i."parentNumber" IS NULL OR coalesce(local_parent.issue_id,parent.issue_id) IS NOT NULL)
      AND (i."securityLevelId" IS NULL OR level.destination IS NOT NULL)`,[projectId,actor.id,id]);
  if (placed.rowCount!==batch.length) throw stale();
  await recordImportedIssueHistory(tx,`SELECT issue_id,$1,'siteProjectImport','null'::jsonb,'true'::jsonb,now(),NULL FROM transfer_legacy`,[actor.id]);
  await client.query(`UPDATE site_export_project_import_items m SET issue_id=i.issue_id FROM transfer_legacy i
    WHERE m.job_id=$1 AND m.id=i.item_id`,[id]);
  return batch;
}

async function snapshotProject({client}:Transaction,projectId:string,id:string,workflow:WorkflowScheme,version:number) {
  await client.query(`INSERT INTO site_export_project_import_workspace(project_id,job_id,saved_workflow,saved_counter,saved_catalogue)
    SELECT $1,$2,$3,c.last_number,jsonb_build_object('workflowVersion',$4::integer,
      'levels',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM permission_levels x WHERE x.project_id=$1),
      'components',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM project_components x WHERE x.project_id=$1),
      'versions',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM release_versions x WHERE x.project_id=$1),
      'boards',(SELECT coalesce(jsonb_agg(x.id),'[]') FROM boards x WHERE x.project_id=$1),
      'sprints',(SELECT coalesce(jsonb_agg(x.id),'[]') FROM board_sprints x WHERE x.project_id=$1),
      'closedFields',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM customfield_withdrawals x WHERE x.project_id=$1),
      'unconfirmedRules',(SELECT coalesce(jsonb_agg(x.field_id),'[]') FROM customfield_unconfirmed_rules x WHERE x.project_id=$1),
      'fields',(SELECT coalesce(jsonb_agg(x.id),'[]') FROM customfield_definitions x WHERE x.owner_project_id=$1))
    FROM issue_counters c WHERE c.project_id=$1`,[projectId,id,workflow,version]);
}

async function rollbackProject(tx:Transaction,workflows:WorkflowPublication,attachments:IssueAttachments,issues:Issues,
  projectId:string,id:string,failure:string,size:number) {
  const {client} = tx;
  const removed = await issues.removeStagedProjectImportBatch(tx,projectId,id,size*10);
  if (removed.length) return {ids:removed,processed:0,hasMore:true};
  const {rows:files} = await client.query<{source:string;destination:string}>(`SELECT source,destination
    FROM site_export_project_import_files WHERE job_id=$1 ORDER BY source LIMIT $2`,[id,size]);
  if (files.length) {
    for (const {destination} of files) await attachments.discardRestoredProjectAttachment(destination);
    await client.query(`DELETE FROM site_export_project_import_files
      WHERE job_id=$1 AND source=ANY($2::uuid[])`,[id,files.map(file=>file.source)]);
    return {ids:files.map(file=>file.source),processed:0,hasMore:true};
  }
  const {rows:[snapshot]} = await client.query<Workspace>(`SELECT saved_workflow,saved_counter,saved_catalogue
    FROM site_export_project_import_workspace WHERE job_id=$1`,[id]);
  if (snapshot) {
    await restoreCatalogue(client,projectId,id,snapshot.saved_catalogue);
    await workflows.installStatuses(tx,projectId,snapshot.saved_workflow);
    await workflows.retireStatuses(client,projectId,snapshot.saved_workflow.statuses.map(status=>status.id));
    await client.query(`UPDATE workflow_schemes SET live=$2,draft=NULL,version=$3 WHERE project_id=$1`,
      [projectId,snapshot.saved_workflow,snapshot.saved_catalogue.workflowVersion]);
    await client.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[projectId,snapshot.saved_counter]);
    await client.query('DELETE FROM site_export_project_import_workspace WHERE job_id=$1',[id]);
  }
  await client.query('UPDATE site_export_project_imports SET installed_revision=NULL WHERE id=$1',[id]);
  return {ids:[],processed:0,failed:failure};
}

async function restoreCatalogue(client:PoolClient,projectId:string,jobId:string,snapshot:Record<string,unknown>) {
  const closed = "(SELECT destination FROM site_export_project_import_refs WHERE job_id=$2 AND kind='closedField')";
  await client.query(`DELETE FROM customfield_withdrawals WHERE project_id=$1 AND field_id IN ${closed}`,[projectId,jobId]);
  await client.query(`INSERT INTO customfield_withdrawals SELECT x.* FROM jsonb_populate_recordset(NULL::customfield_withdrawals,$3::jsonb) x
    WHERE x.project_id=$1 AND x.field_id IN ${closed}`,[projectId,jobId,JSON.stringify(snapshot.closedFields ?? [])]);
  await client.query('DELETE FROM customfield_unconfirmed_rules WHERE project_id=$1',[projectId]);
  await awaitConfirmation(client,projectId,snapshot.unconfirmedRules as string[] | undefined ?? []);
  // Catalogue entries may already have existed in an empty project. Remove only
  // the imported entries and restore the properties the installer overwrote.
  for (const [table,entries,scope,kind] of [
    ['board_sprints','sprints','project_id','sprint'],['boards','boards','project_id','board'],
    ['customfield_definitions','fields','owner_project_id','field'],['customfield_definitions','fields','owner_project_id','closedField'],
  ] as const) await client.query(`DELETE FROM ${table} WHERE ${scope}=$1 AND id::text NOT IN (SELECT jsonb_array_elements_text($2::jsonb))
    AND id IN (SELECT destination FROM site_export_project_import_refs WHERE job_id=$3 AND kind=$4)`,
  [projectId,JSON.stringify(snapshot[entries]),jobId,kind]);
  for (const [table,entries,kind,updates] of [
    ['permission_levels','levels','securityLevelId','principals=x.principals'],
    ['project_components','components','component','description=x.description,archived=x.archived,default_assignee=x.default_assignee,lead_id=x.lead_id'],
    ['release_versions','versions','version','description=x.description,start_date=x.start_date,release_date=x.release_date,released=x.released,archived=x.archived'],
  ] as const) {
    const saved = JSON.stringify(snapshot[entries]);
    await client.query(`DELETE FROM ${table} WHERE project_id=$1
      AND id NOT IN (SELECT id FROM jsonb_populate_recordset(NULL::${table},$2::jsonb))
      AND id IN (SELECT destination FROM site_export_project_import_refs WHERE job_id=$3 AND kind=$4)`,[projectId,saved,jobId,kind]);
    await client.query(`UPDATE ${table} t SET ${updates} FROM jsonb_populate_recordset(NULL::${table},$2::jsonb) x
      WHERE t.project_id=$1 AND t.id=x.id AND t.id IN (
        SELECT destination FROM site_export_project_import_refs WHERE job_id=$3 AND kind=$4)`,[projectId,saved,jobId,kind]);
  }
}
