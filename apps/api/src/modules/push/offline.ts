import {Controller,Get,Header,Inject,Injectable,Post,Req} from '@nestjs/common';
import {documentToText,idSchema,offlineLeaseQuerySchema,offlineLeaseSchema,readLegacyMarkdown,
  type Actor,type OfflineIssue,type OfflineLease,type RichDocument} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,SessionOnly,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiDocumentBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {constantText,localeSql} from '../../core/issue-constant-text';
import {IssueReader,Issues,issueCreateRequestSchema,issueCreationResultSchema} from '../issues';

const draftSchema = () => z.object({id:idSchema,userId:idSchema,issue:issueCreateRequestSchema()}).strict();
const empty = z.object({}).strict();
type Draft = z.infer<ReturnType<typeof draftSchema>>;
type SnapshotRow = OfflineIssue & {document:RichDocument|null;plain:boolean};

@Injectable()
export class OfflineAccess {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader) {}

  async lease(actor:Actor, {issues:ids,creation}:z.output<typeof offlineLeaseQuerySchema>):Promise<OfflineLease> {
    const {rows:[row]} = await this.db.pool.query<{
      language:OfflineLease['language'];theme:OfflineLease['theme'];expiresAt:Date|null;
    }>(`SELECT localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
        u.theme,CASE WHEN NOT $3::boolean AND cardinality(site.ip_allowlist)=0 THEN
          least(statement_timestamp()+interval '24 hours',account_session_expiry(s,policy),
            CASE WHEN policy.idle_minutes<>0 THEN s.last_seen_at+policy.idle_minutes*interval '1 minute' END)
        END AS "expiresAt"
        FROM sessions s JOIN users u ON u.id=s.user_id CROSS JOIN account_security_policy policy
        CROSS JOIN policy_settings site
        WHERE s.id=$1 AND u.id=$2 AND account_session_live(s,policy)`,[actor.sessionId,actor.id,Boolean(actor.guest)]);
    if (!row) throw new ApiError(401,'UNAUTHENTICATED','Session expired');
    const visible = this.access.visibleIssues(actor);
    const status = constantText('s', localeSql(row.language));
    const snapshots = row.expiresAt && ids.length ? (await this.db.pool.query<SnapshotRow>(
      `SELECT i.id,p.key || '-' || i.number AS key,i.title,${status} AS status,i.project_id AS "projectId",
         t.hierarchy_level AS "hierarchyLevel",
         i.description,i.description_doc AS document,i.description_plain AS plain
       FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
       JOIN issue_statuses s ON s.id=i.status_id
       JOIN issue_types t ON t.id=i.type_id
       WHERE i.id=ANY($${visible.values.length+1}::uuid[]) AND i.security_level_id IS NULL
         AND NOT p.archived AND (p.classification IS NULL OR p.classification IN ('public','internal'))`,
      [...visible.values,ids],
    )).rows : [];
    const issues = snapshots.map(({document,plain,description,projectId,hierarchyLevel,...issue}) => ({...issue,
      description:(document ? documentToText(document) : plain ? description : documentToText(readLegacyMarkdown(description))).slice(0,4000),
      ...(creation && {projectId,hierarchyLevel}),
    }));
    let creationProjectIds:string[]|undefined;
    if (creation) {
      creationProjectIds = [];
      if (row.expiresAt) {
        const scope = this.access.accessibleProjects(actor,'issue.create');
        const {rows} = await this.db.pool.query<{id:string}>(`
          SELECT p.id FROM projects p JOIN (${scope.sql}) allowed USING(id)
          WHERE NOT p.archived AND (p.classification IS NULL OR p.classification IN ('public','internal'))
          ORDER BY p.key,p.id
        `,scope.values);
        creationProjectIds = rows.map(({id}) => id);
      }
    }
    return {userId:actor.id,language:row.language,theme:row.theme,expiresAt:row.expiresAt?.toISOString() ?? null,
      issueIds:issues.map(issue=>issue.id),issues,creationProjectIds};
  }

  submit(actor:Actor, projectId:string, draft:Draft) {
    if (actor.id!==draft.userId.toLowerCase()) throw new ApiError(409,'CONFLICT','Sign in with the account that saved this draft');
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {rowCount:reserved} = await client.query(
        `INSERT INTO push_draft_receipts(user_id,draft_id,project_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [actor.id,draft.id,projectId],
      );
      if (!reserved) {
        await this.access.lockPermissionChanges(client,'shared');
        await this.access.requireProject(actor,'issue.create',projectId,client);
        const {rows:[saved]} = await client.query<{project_id:string;issue_id:string|null}>(
          'SELECT project_id,issue_id FROM push_draft_receipts WHERE user_id=$1 AND draft_id=$2',
          [actor.id,draft.id],
        );
        if (!saved || saved.project_id!==projectId || !saved.issue_id || !await this.reader.canRead(actor,saved.issue_id,projectId,false,client))
          throw new ApiError(409,'OFFLINE_DRAFT_SUBMITTED','This draft was already submitted');
        return this.reader.detail(actor,{id:saved.issue_id},client);
      }
      const {id,result} = await this.issues.createInTransaction(tx,actor,projectId,draft.issue);
      await client.query('UPDATE push_draft_receipts SET issue_id=$3 WHERE user_id=$1 AND draft_id=$2',[actor.id,draft.id,id]);
      return result;
    });
  }
}

@Controller('pwa')
@SessionOnly()
export class OfflineController {
  constructor(@Inject(OfflineAccess) private readonly offline:OfflineAccess) {}

  @Get('offline-lease')
  @Require('push.view')
  @Header('Cache-Control','no-store')
  @ApiResponse(offlineLeaseSchema)
  lease(@Req() req:ActorRequest,@ApiQuery(offlineLeaseQuerySchema) input:unknown) {
    return this.offline.lease(req.actor,parse(offlineLeaseQuerySchema,input));
  }

  @Post('projects/:projectId/drafts')
  @Require('issue.create','projectId')
  @ApiAdditionalResponse(409,422)
  @ApiResponse(issueCreationResultSchema)
  submit(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:unknown,@ApiDocumentBody(draftSchema) input:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.offline.submit(req.actor,parse(idSchema,id),parse(draftSchema(),input));
  }
}
