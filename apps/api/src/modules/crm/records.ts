import {Inject,Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {pageSchema,type Actor,type CrmImport} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,backfillReady,parse,visibleIssues,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {readPageCursor,signPageCursor} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {EcosystemJobs} from '../ecosystem-jobs';
import {IssueReader} from '../issues';
import {crmManage,CrmSettings,missingCrm} from './settings';
import {recordIdFor} from './provider';
import {crmJournalBackfill} from './journal-backfill';

export const crmImportJob='crm.import';
export type CrmRecord={
  id:string;connection_id:string;project_id:string;record_id:string;issue_id:string|null;requested_by:string|null;
  target_issue_id:string|null;remote_missing:boolean;
  token_id:string|null;oauth_client_id:string|null;request_id:string;delivery_revision:number;state:CrmImport['state'];
};
type RecordView=Omit<CrmImport,'createdAt'> & {createdAt:Date};
type HistoryKey={id:string;createdAt:Date;instant:string};
type Audience={project_wide:boolean;author:boolean;assignee:boolean;security_levels:string[]};
type Query=Pick<PoolClient,'query'>;
const view=(record:RecordView):CrmImport=>({...record,createdAt:record.createdAt.toISOString()});
const historyOrder={keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
const emptyAudience:Audience={project_wide:false,author:false,assignee:false,security_levels:[]};
const visibleIssueLimit=256;
const targetIssue='coalesce(r.issue_id,r.target_issue_id)';
const activeConnection=`(r.connection_id=ANY(ARRAY(
  SELECT id FROM crm_connections WHERE project_id=$1 AND deleted_at IS NULL))) IS TRUE`;
const journalOrder='r.created_at DESC,r.id DESC';
const journalColumns='r.id,r.created_at AS "createdAt",r.created_at::text AS instant';

function cursorFilter(position:readonly (string|null)[]|undefined,values:unknown[]) {
  if (!position) return '';
  return `AND (r.created_at,r.id)<($${values.push(position[0])}::timestamptz,$${values.push(position[1])}::uuid)`;
}

@Injectable()
export class CrmRecords {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(CrmSettings) private readonly settings:CrmSettings,@Inject(EcosystemJobs) private readonly queue:EcosystemJobs,
    @Inject(IssueReader) private readonly reader:IssueReader) {}

  async list(actor:Actor,projectId:string,input:unknown) {
    const page=parse(pageSchema,input);
    const cursorContext=`crm.imports:${projectId}:${actor.id}`;
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const position=page.cursor?await readPageCursor<HistoryKey>(this.db,cursorContext,historyOrder,page.cursor,client):undefined;
      const audience=await this.audience(client,actor,projectId);
      const limit=page.limit+1;
      const keys=audience&&backfillReady(crmJournalBackfill)
        ? await this.keysByAudience(client,actor,projectId,audience,position,limit)
        : await this.legacyJournalKeys(client,actor,projectId,audience,position,limit);
      const items=keys.slice(0,page.limit);
      const last=items.at(-1);
      const records=await this.historyRecords(client,actor,projectId,items.map(row=>row.id),audience);
      const nextCursor=last&&keys.length>page.limit
        ? await signPageCursor<HistoryKey>(this.db,cursorContext,historyOrder,[last.instant,last.id],client)
        : null;
      return {items:items.flatMap(({id})=>{const record=records.get(id);return record?[view(record)]:[];}),nextCursor};
    });
  }

  private issueRule(actor:Actor,audience:Audience|undefined,values:unknown[]) {
    if (!audience) {
      const visibility=visibleIssues(this.access,actor);
      const offset=values.length;
      values.push(...visibility.values);
      const sql=visibility.sql.replace(/\$(\d+)/g,(_,parameter:string)=>'$'+(offset+Number(parameter)));
      return `EXISTS(SELECT FROM (${sql}) allowed WHERE allowed.id=i.id)`;
    }
    const user='$'+values.push(actor.id);
    const wide='$'+values.push(audience.project_wide);
    const author='$'+values.push(audience.author);
    const assignee='$'+values.push(audience.assignee);
    const levels='$'+values.push(audience.security_levels);
    return `i.deleted_at IS NULL AND i.archived_at IS NULL
      AND (i.security_level_id IS NULL OR i.security_level_id=ANY(${levels}::uuid[]))
      AND (${wide} OR (${author} AND i.author_id=${user}) OR (${assignee} AND i.assignee_id=${user}))`;
  }

  // Merge at most a page from each active connection and each readable audience. The keys
  // include the whole visibility prefix, so hidden records never extend an index range.
  private async keysByAudience(client:Query,actor:Actor,projectId:string,audience:Audience,
    position:readonly (string|null)[]|undefined,limit:number) {
    const values:unknown[]=[projectId];
    const after=cursorFilter(position,values);
    const pageLimit='$'+values.push(limit);
    const seek=(condition:string,buckets='',order=journalOrder)=>`
      SELECT recent.id,recent.created_at FROM active_connections connection ${buckets}
      CROSS JOIN LATERAL (
        SELECT r.id,r.created_at FROM crm_journal_scope r
        WHERE r.project_id=$1 AND r.connection_id=connection.id AND ${condition} ${after}
        ORDER BY ${order} LIMIT ${pageLimit}
      ) recent`;
    const streams=[seek('r.issue_id IS NULL')];
    const user=audience.project_wide||(!audience.author&&!audience.assignee)?null:'$'+values.push(actor.id);
    const subjects=audience.project_wide?['TRUE']:[
      ...audience.author?['r.author_id='+user]:[],
      ...audience.assignee?['r.assignee_id='+user]:[],
    ];
    const levels=subjects.length&&audience.security_levels.length?'$'+values.push(audience.security_levels):undefined;
    for (const subject of subjects) {
      const bound='r.listed AND r.issue_id IS NOT NULL AND '+subject;
      // Match the index order even when the planner does not treat IS NULL as an equality key.
      streams.push(seek(bound+' AND r.security_level_id IS NULL','','r.security_level_id,'+journalOrder));
      if (levels) streams.push(seek(bound+' AND r.security_level_id=level.id',`CROSS JOIN unnest(${levels}::uuid[]) level(id)`));
    }
    // The author and assignee streams can contain the same record.
    const union=!audience.project_wide && audience.author && audience.assignee?' UNION ':' UNION ALL ';
    const {rows}=await client.query<HistoryKey>(`
      WITH active_connections AS MATERIALIZED (
        SELECT id FROM crm_connections WHERE project_id=$1 AND deleted_at IS NULL
      )
      SELECT ${journalColumns} FROM (${streams.join(union)}) r
      ORDER BY ${journalOrder} LIMIT ${pageLimit}`,values);
    return rows;
  }

  private async legacyJournalKeys(client:Query,actor:Actor,projectId:string,audience:Audience|undefined,
    position:readonly (string|null)[]|undefined,limit:number) {
    // Preserve the existing journal during the background backfill and for custom visibility.
    await client.query('SET LOCAL enable_bitmapscan=off');
    const sample=await this.journalKeys(client,actor,projectId,audience,position,limit,2*limit);
    if (sample.length===limit) return sample;
    const issues=audience&&await this.visibleIssueIds(client,actor,projectId,audience);
    return issues&&issues.length<=visibleIssueLimit
      ? this.keysForIssues(client,projectId,issues,position,limit)
      : this.journalKeys(client,actor,projectId,audience,position,limit);
  }

  private async journalKeys(client:Query,actor:Actor,projectId:string,audience:Audience|undefined,
    position:readonly (string|null)[]|undefined,limit:number,sample?:number) {
    const values:unknown[]=[projectId];
    const after=cursorFilter(position,values);
    const rule=this.issueRule(actor,audience,values);
    const journal=sample===undefined?'crm_records':`(
      SELECT id,connection_id,issue_id,target_issue_id,project_id,created_at FROM crm_records r
      WHERE r.project_id=$1 ${after} ORDER BY ${journalOrder} LIMIT $${values.push(sample)}
    )`;
    const {rows}=await client.query<HistoryKey>(`
      SELECT ${journalColumns} FROM ${journal} r
      WHERE r.project_id=$1 ${after} AND ${activeConnection}
        AND (${targetIssue} IS NULL OR EXISTS(
          SELECT FROM (
            SELECT id,project_id,deleted_at,archived_at,security_level_id,author_id,assignee_id
            FROM issues WHERE id=${targetIssue} LIMIT 1
          ) i WHERE i.project_id=$1 AND ${rule}
        ))
      ORDER BY ${journalOrder} LIMIT $${values.push(limit)}`,values);
    return rows;
  }

  private async visibleIssueIds(client:Query,actor:Actor,projectId:string,audience:Audience) {
    // Separate NULL and concrete security levels into indexable scans. Stop once the audience
    // can no longer use the narrow path; this never walks issues from inaccessible levels.
    const eligible=`project_id=$1 AND deleted_at IS NULL AND archived_at IS NULL
      AND ($2::boolean OR ($3::boolean AND author_id=$4) OR ($5::boolean AND assignee_id=$4))`;
    // Keep each LIMIT on the security-level index even when stale statistics describe
    // unclassified issues as the majority of the project.
    const levelOrder=`ORDER BY security_level_id,number,id LIMIT ${visibleIssueLimit+1}`;
    const {rows}=await client.query<{id:string}>(`
      SELECT id FROM (
        (SELECT id FROM issues WHERE ${eligible} AND security_level_id IS NULL ${levelOrder})
        UNION ALL
        SELECT restricted.id FROM unnest($6::uuid[]) AS level(id) CROSS JOIN LATERAL (
          SELECT id FROM issues WHERE ${eligible} AND security_level_id=level.id ${levelOrder}
        ) restricted
      ) visible_issues LIMIT ${visibleIssueLimit+1}`,
    [projectId,audience.project_wide,audience.author,actor.id,audience.assignee,audience.security_levels]);
    return rows.map(({id})=>id);
  }

  private async keysForIssues(client:Query,projectId:string,issues:string[],
    position:readonly (string|null)[]|undefined,limit:number) {
    const values:unknown[]=[projectId];
    const after=cursorFilter(position,values);
    const pageLimit='$'+values.push(limit);
    const issueIds='$'+values.push(issues);
    const fromIssue=(condition:string)=>`
      SELECT r.id,r.created_at FROM crm_records r WHERE r.project_id=$1 AND ${condition}
        ${after} AND ${activeConnection}
      ORDER BY ${journalOrder} LIMIT ${pageLimit}`;
    const {rows}=await client.query<HistoryKey>(`
      SELECT ${journalColumns} FROM (
        (${fromIssue(targetIssue+' IS NULL')})
        UNION ALL
        SELECT recent.* FROM unnest(${issueIds}::uuid[]) issue(id)
        CROSS JOIN LATERAL (${fromIssue(targetIssue+'=issue.id')}) recent
      ) r ORDER BY ${journalOrder} LIMIT ${pageLimit}`,values);
    return rows;
  }

  private async historyRecords(client:Query,actor:Actor,projectId:string,ids:string[],audience?:Audience,ownPending=false) {
    if (!ids.length) return new Map<string,RecordView>();
    const values:unknown[]=[projectId,ids];
    const project='$1',candidates='$2';
    const rule=this.issueRule(actor,audience,values);
    const pending=ownPending? `AND (r.issue_id IS NOT NULL OR r.requested_by=$${values.push(actor.id)})` : '';
    // Limit each primary-key lookup before testing tenant and visibility predicates.
    const {rows}=await client.query<RecordView>(`
      SELECT r.id,r.connection_id AS "connectionId",r.record_id AS "recordId",r.state,r.created_at AS "createdAt",c.provider,
        r.remote_missing AS "remoteMissing",
        CASE WHEN r.issue_id IS NOT NULL THEN (SELECT key FROM projects WHERE id=${project})||'-'||issue.number END AS "issueKey"
      FROM unnest(${candidates}::uuid[]) AS candidate(id)
      CROSS JOIN LATERAL (SELECT r.* FROM (
        SELECT id,connection_id,record_id,state,created_at,issue_id,target_issue_id,remote_missing,project_id,requested_by
        FROM crm_records WHERE id=candidate.id LIMIT 1
      ) r WHERE r.project_id=${project} ${pending} LIMIT 1) r
      CROSS JOIN LATERAL (SELECT c.provider FROM (
        SELECT provider,deleted_at FROM crm_connections WHERE id=r.connection_id LIMIT 1
      ) c WHERE c.deleted_at IS NULL LIMIT 1) c
      LEFT JOIN LATERAL (SELECT i.number
        FROM (SELECT id,project_id,number,deleted_at,archived_at,security_level_id,author_id,assignee_id
          FROM issues WHERE id=coalesce(r.issue_id,r.target_issue_id) LIMIT 1) i
        WHERE i.project_id=${project} AND ${rule} LIMIT 1) issue ON coalesce(r.issue_id,r.target_issue_id) IS NOT NULL
      WHERE coalesce(r.issue_id,r.target_issue_id) IS NULL OR issue.number IS NOT NULL`,values);
    return new Map(rows.map(row=>[row.id,row]));
  }

  // The audience is resolved once, so each record checks its issue by comparing columns of the primary-key row.
  private async audience(client:Query,actor:Actor,projectId:string) {
    const groups=actor.readProjectId?undefined:this.access.issueVisibilityGroups(actor,projectId);
    return groups?(await client.query<Audience>(groups.sql,groups.values)).rows[0]??emptyAudience:undefined;
  }

  async detail(actor:Actor,projectId:string,id:string,client:Query=this.db.pool) {
    const ownPending=!await this.access.can(actor,crmManage,{projectId},client,'read');
    const row=(await this.historyRecords(client,actor,projectId,[id],await this.audience(client,actor,projectId),ownPending)).get(id);
    if (!row) throw missingCrm();
    return view(row);
  }

  async requireRequester(client:PoolClient,record:CrmRecord) {
    const {rows:[owner]}=await client.query<{id:string;sysadmin:boolean}>(`
      SELECT id,sysadmin FROM users u WHERE id=$1 AND ${admittedAccount('u')} FOR SHARE OF u`,[record.requested_by]);
    if (!owner) throw missingCrm();
    const actor:Actor={...owner,sessionId:''};
    await this.access.requireProject(actor,'crm.use',record.project_id,client,undefined,'write');
    if (record.target_issue_id) await this.target(client,actor,record.project_id,{id:record.target_issue_id});
    else await this.access.requireProject(actor,'issue.create',record.project_id,client,undefined,'write');
    if (record.token_id) await requireLiveMutationToken(client,{...actor,token:{
      id:record.token_id,scopes:[],serviceAccount:false,oauthClientId:record.oauth_client_id??undefined,
    }},record.project_id);
  }

  async target(client:PoolClient,actor:Actor,projectId:string,selector:{id:string}|{key:string},lock=false) {
    const issue=await this.reader.find(actor,selector,client,lock).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===404) throw missingCrm();
      throw error;
    });
    if (issue.projectId!==projectId) throw missingCrm();
    const exportable=await client.query(`
      SELECT FROM issues WHERE id=$1 AND security_level_id IS NULL AND deleted_at IS NULL AND archived_at IS NULL`,[issue.id]);
    if (!exportable.rowCount) throw missingCrm();
    await this.access.requireProject(actor,'issue.edit',projectId,client,issue.id,'write');
    return issue;
  }

  submit(actor:Actor,projectId:string,connectionId:string,value:string,issueKey?:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,projectId);
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'crm.use',projectId,client,undefined,'write');
      if (!issueKey) await this.access.requireProject(actor,'issue.create',projectId,client,undefined,'write');
      const connection=await this.settings.read(client,projectId,connectionId,'FOR SHARE');
      // Take the issue lock before the CRM record lock, matching the linking worker.
      const target=issueKey?await this.target(client,actor,projectId,{key:issueKey},true):undefined;
      await requireLiveMutationToken(client,actor,projectId);
      if (!connection.enabled||!connection.actorId||!connection.typeId) throw missingCrm();
      if (connection.authorization==='required') throw new ApiError(409,'CRM_AUTHORIZATION_REQUIRED','Reconnect the CRM account');
      const recordId=recordIdFor(connection.provider,value);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[connectionId+':crm:'+recordId]);
      const {rows:[current]}=await client.query<CrmRecord>(`
        SELECT * FROM crm_records WHERE connection_id=$1 AND record_id=$2 FOR UPDATE`,[connectionId,recordId]);
      if (current&&(current.state==='linked'||current.state==='pending')) {
        const detail=await this.detail(actor,projectId,current.id,client);
        if (target && target.id!==(current.issue_id??current.target_issue_id))
          throw new ApiError(409,'CRM_RECORD_ALREADY_LINKED','The CRM record already has a different work item');
        return detail;
      }
      const record=await this.request(tx,{actor,projectId,connectionId,recordId,revision:connection.deliveryRevision,
        id:current?.id,targetIssueId:target?.id});
      await this.queue.enqueue(tx,projectId,crmImportJob,record.id,record.request_id);
      return this.detail(actor,projectId,record.id,client);
    });
  }

  private async request({client}:Transaction,input:{actor:Actor;projectId:string;connectionId:string;recordId:string;
    revision:number;id?:string;targetIssueId?:string}) {
    const {actor,projectId,connectionId,recordId,revision,id,targetIssueId}=input;
    const requestId=randomUUID();
    const {rows:[record]}=await client.query<CrmRecord>(`
      INSERT INTO crm_records(id,project_id,connection_id,record_id,requested_by,token_id,oauth_client_id,delivery_revision,request_id,target_issue_id)
      VALUES(coalesce($1,gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(id) DO UPDATE SET
        requested_by=excluded.requested_by,token_id=excluded.token_id,oauth_client_id=excluded.oauth_client_id,
        delivery_revision=excluded.delivery_revision,request_id=excluded.request_id,created_at=clock_timestamp(),state='pending',
        target_issue_id=excluded.target_issue_id,remote_missing=false
      RETURNING *`,[id??null,projectId,connectionId,recordId,actor.id,actor.token?.id??null,actor.token?.oauthClientId??null,
        revision,requestId,targetIssueId??null]);
    return record!;
  }
}
