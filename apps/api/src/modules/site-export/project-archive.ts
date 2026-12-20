import { Inject, Injectable, StreamableFile } from '@nestjs/common';
import {
  siteProjectArchiveBytes, siteProjectArchiveSchema, siteProjectStreamHeaderSchema,
  type Actor, type RichDocument, type SiteProjectArchive, type SiteProjectArchiveIssue,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, type ActorRequest } from '../../core';
import { chargeRead } from '../../core/api-admission';
import { appendAudit, clientFamily } from '../../core/audit';
import { clientAddress } from '../../core/client-address';
import { requireLiveMutationToken } from '../../core/token-admission';
import { IssueAttachments } from '../issues';
import { accountSessionProof } from '../sessions';
import { chargeProjectLines, projectArchiveResponse } from './project-archive-response';
import { archivedClosedFields } from './closed-fields';
import { exportWorkflowReferences, projectTransferContext } from './project-workflow';
import { portableDescription, projectLines } from './project-stream-source';

const maxProjectArchiveBytes = siteProjectArchiveBytes-1024;
export const maxProjectArchiveIssues = 4000;
export const unsupportedProjectArchive = () =>
  new ApiError(409,'SITE_PROJECT_ARCHIVE_UNSUPPORTED','Some project data cannot be represented by the archive');

@Injectable()
export class ProjectArchive {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueAttachments) private readonly attachments:IssueAttachments) {}

  private async requireDownloadAccess(req:ActorRequest, projectId:string, client:PoolClient) {
    const {actor} = req;
    await this.access.requireProject(actor,'site-export.project.view',projectId,client,undefined,'read');
    await this.access.requireProject(actor,'workflow.manage',projectId,client,undefined,'read');
    if (actor.token) await requireLiveMutationToken(client,actor,projectId);
    else if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
  }

  async rejectLegacyPreparation(req:ActorRequest, projectId:string) {
    await this.db.transaction(({client})=>this.requireDownloadAccess(req,projectId,client));
    // This is the refresh instruction already localized by the retired client.
    throw new ApiError(409,'CSRF_REJECTED','Refresh the page and try again.');
  }

  async archive(req:ActorRequest, projectId:string, mode:SiteProjectArchive['mode'],stream:boolean) {
    const {actor} = req;
    const prepared = await chargeRead(req,()=>this.prepare(req,projectId,mode,stream),{
      results:value=>value.kind==='json' ? value.data : value.header,
    });
    const ip = await clientAddress(req);
    await this.db.transaction(async ({client}) => {
      await this.requireDownloadAccess(req,projectId,client);
      await appendAudit(client,{id:projectId},{
        actorId:actor.id,via:actor.token ? (actor.token.serviceAccount ? 'service' : 'token') : 'session',
        credentialId:actor.token?.id ?? null,oauthClientId:actor.token?.oauthClientId,action:'site-export.project.view',
        projectId,objectId:projectId,ip,userAgent:clientFamily(req.get('user-agent')),
        details:{method:req.method,route:'/projects/:projectId/site-export/archive'},
      });
    });
    const filename = 'taskcup-'+prepared.key+'-'+mode;
    if (prepared.kind==='stream') return projectArchiveResponse(req.res,'attachment; filename="'+filename+'.ndjson"',req.method==='HEAD',
      signal=>chargeProjectLines(req,projectLines(this.db,this.access,this.attachments,actor,projectId,prepared.header,signal),signal));
    req.res?.setHeader('X-Taskcup-Archive-Contents',mode==='project' ? 'issue-fields-only' : 'workflow-only');
    req.res?.setHeader('Link',`</api/projects/${projectId}/site-export/archive?mode=${mode}&stream=true>; rel="alternate"; type="application/x-ndjson"`);
    return new StreamableFile(prepared.payload,{type:'application/json',disposition:'attachment; filename="'+filename+'.json"',
      length:prepared.payload.length});
  }

  private async prepare(req:ActorRequest,projectId:string,mode:SiteProjectArchive['mode'],stream:boolean) {
    const {actor} = req;
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await this.requireDownloadAccess(req,projectId,client);
      req.res?.setHeader('Accept-Ranges','none');
      if (req.method==='GET' && req.get('range')!==undefined)
        throw new ApiError(416,'SITE_PROJECT_EXPORT_RANGE','Project archives must be downloaded from the beginning');
      const {live:workflow,source,types,priorities} = await projectTransferContext(client,projectId);
      const hidden = await archivedClosedFields(client,projectId,workflow);
      const metadata = {
        format:'taskcup-project',mode,source,workflow,types,priorities,
        ...await exportWorkflowReferences(client,workflow,hidden.closedFields),...hidden,
      } as const;
      const levels = stream ? [] : (await client.query<NonNullable<SiteProjectArchive['securityLevels']>[number]>(`
        SELECT l.id,l.name,CASE WHEN $3 THEN l.principals ELSE ARRAY(
          SELECT t FROM unnest(l.principals) t WHERE t=ANY(a.tokens)) END AS principals
        FROM permission_levels l CROSS JOIN LATERAL (SELECT permission_subjects($2,$1,false) AS tokens OFFSET 0) a
        WHERE l.project_id=$1 AND ($3 OR l.principals && a.tokens) ORDER BY l.id`,[projectId,actor.id,
        await this.access.can(actor,'permissions.security',{projectId},client)])).rows;
      const streamed = () => {
        const header = siteProjectStreamHeaderSchema.safeParse({...metadata,version:2});
        if (!header.success) throw unsupportedProjectArchive();
        return {kind:'stream',key:source.key,header:header.data} as const;
      };
      if (stream) return streamed();
      const issues = mode==='project' ? await this.issueArchive(client,actor,projectId) : [];
      if (issues.length>maxProjectArchiveIssues) return streamed();
      const usedLevels = new Set(issues.map(({securityLevelId})=>securityLevelId));
      const retainedLevels = mode==='project' ? levels.filter(level=>usedLevels.has(level.id)) : levels;
      const portable = siteProjectArchiveSchema.safeParse({
        ...metadata,version:1,issues,...(retainedLevels.length && {securityLevels:retainedLevels}),
      });
      if (!portable.success) throw unsupportedProjectArchive();
      const payload = Buffer.from(JSON.stringify(portable.data),'utf8');
      if (payload.length>maxProjectArchiveBytes) return streamed();
      return {kind:'json',key:source.key,data:portable.data,payload} as const;
    });
  }

  private async issueArchive(client:PoolClient, actor:Actor, projectId:string) {
    const visible = this.access.visibleIssues({...actor,readProjectId:projectId});
    const scope = '$'+(visible.values.length+1);
    const limit = '$'+(visible.values.length+2);
    const {rows} = await client.query<SiteProjectArchiveIssue & {descriptionDocument:RichDocument|null}>(`
      WITH transferable AS NOT MATERIALIZED (${visible.sql})
      SELECT i.number,i.title,i.description,i.description_doc AS "descriptionDocument",i.type_id AS "typeId",
          i.status_id AS "statusId",i.priority_id AS "priorityId",parent.number AS "parentNumber",i.labels,
          i.due_date::text AS "dueDate",i.security_level_id AS "securityLevelId"
       FROM transferable i JOIN issue_types t ON t.id=i.type_id
       LEFT JOIN LATERAL (SELECT id,number FROM transferable WHERE id=i.parent_id LIMIT 1) parent ON true
       WHERE i.project_id=${scope} AND (NOT t.subtask OR parent.id IS NOT NULL)
       ORDER BY i.number LIMIT ${limit}`,[...visible.values,projectId,maxProjectArchiveIssues+1]);
    return rows.map(({descriptionDocument,securityLevelId,...issue})=>({
      ...issue,description:portableDescription(issue.description,descriptionDocument),...(securityLevelId && {securityLevelId}),
    }));
  }
}
