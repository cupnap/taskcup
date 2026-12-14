import {Inject, Injectable, Module, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,
  offsetDateTimeCheck, boardIdSchema, createIssueSchema, createSprintSchema, createVersionSchema, createWorklogSchema, idSchema, optionalWithoutDefault,
  issueCommentTextSchema, issueDescriptionSchema, issueKeySchema, issueLinkTypeSchema, nameSchema, releaseVersionSchema,
  worklogDurationSchema, type Action,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {appendAudit} from '../../core/audit';
import {commentAudienceSql,commentSubjectKeys} from '../../core/comment-audience';
import {BoardConfig, BoardSprints, featureModule as BoardsModule} from '../boards';
import {IssueCreation, featureModule as IssueOperationsModule} from '../issue-ops';
import {IssueActivity, IssueAttachments, IssueLinks, IssueReader, Issues, featureModule as IssuesModule} from '../issues';
import {Releases, featureModule as ReleasesModule} from '../releases';
import {Worklogs, featureModule as WorklogModule} from '../worklog';
import {registerAutomationAction, type AutomationActionContext} from './registry';
import {patternMatch, validateAutomationPattern} from './smart';

type Context = AutomationActionContext;
type Config = Readonly<Record<string,string>>;
const invalidConfiguration = () => new ApiError(400,'INVALID_INPUT','Invalid automation action configuration');
const missing = () => new ApiError(404,'NOT_FOUND','Automation action target not found');
const targetNeeded = () => new ApiError(400,'AUTOMATION_TARGET','A work item or project is required for this step');
const flag = taskcupPipeline(z.enum(['true','false']).transform(value=>value==='true')).optional();
const requiredId = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
const clearableId = requiredId.or(taskcupPipeline(z.literal('none').transform(()=>null))).optional();
const versionReference = taskcupUnion([requiredId,nameSchema]);
const duration = taskcupPipeline(taskcupPipeline(z.string().transform(value => /^\d+$/.test(value) ? Number(value) : value)).pipe(worklogDurationSchema))
  .refine(value=>typeof value!=='number' || value>0);
const date = taskcupUnion([z.string().date(),taskcupPipeline(z.string().check(offsetDateTimeCheck).transform(value=>value.slice(0,10)))])
  .refine(value=>!value.startsWith('0000')).optional();
const filenamePattern = z.string().min(1).max(256).refine(value=>{
  try {
    validateAutomationPattern(value);
    // Compilation checks the syntax before a rule is saved and never matches input.
    // Matching uses the bounded PostgreSQL engine.
    // eslint-disable-next-line regex-safety/dynamic-regex
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}, 'Unsafe or invalid attachment filename pattern');
const commentReference = z.enum(['first','last']).or(requiredId);

function current(context: Context) {
  if (!context.issue) throw targetNeeded();
  return context.issue;
}
function projectIds(context: Context) {
  return context.rule.scope.kind==='projects' ? context.rule.scope.projectIds : null;
}
function scoped(context: Context, projectId: string) {
  if (projectIds(context)?.includes(projectId)===false) throw missing();
}
export function domainAudit({tx,actor}: Pick<Context,'tx'|'actor'>, action: Action, projectId:string|null, objectId:string, route:string) {
  return appendAudit(tx.client,null,{actorId:actor.id,action,via:'system',projectId,objectId,
    credentialId:null,ip:null,userAgent:'other',details:{method:'SYSTEM',route}});
}
function validateLiteralDateOrder(start: string|undefined, end: string|undefined) {
  if (!start || !end || start.includes('{{') || end.includes('{{')) return;
  if (start.slice(0,10)>end.slice(0,10)) throw invalidConfiguration();
}

export async function hasAutomationAttachments(tx: Transaction, issueId: string) {
  return !!(await tx.client.query(
    `SELECT 1 FROM issue_attachments a JOIN issues i ON i.id=a.issue_id
     WHERE a.issue_id=$1 AND i.project_id NOT IN (SELECT policy_blocked_projects('attachments')) LIMIT 1`,[issueId],
  )).rowCount;
}

@Injectable()
class DomainActions implements OnModuleInit, OnModuleDestroy {
  private readonly unregister: (()=>void)[] = [];
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueCreation) private readonly copies: IssueCreation,
    @Inject(IssueActivity) private readonly activity: IssueActivity,
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(IssueLinks) private readonly links: IssueLinks,
    @Inject(Worklogs) private readonly worklogs: Worklogs,
    @Inject(Releases) private readonly releases: Releases,
    @Inject(BoardConfig) private readonly boards: BoardConfig,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
  ) {}

  private add<Shape extends Record<string,z.ZodType>>(name: string, shape: Shape,
    run: (context: Context, input: z.output<z.ZodObject<Shape,z.core.$strict>>) => Promise<void>, check?: (config: Config)=>void) {
    const schema = z.object(shape).strict();
    this.unregister.push(registerAutomationAction('automation.'+name,
      (context,config)=>run(context,parse(schema,config)),
      config=>{
        if (Object.keys(config).some(key=>!Object.hasOwn(shape,key))) throw invalidConfiguration();
        for (const [key,field] of Object.entries(shape)) {
          const value = config[key];
          if (value?.includes('{{')) continue;
          parse(field,value);
        }
        check?.(config);
      },this.db));
  }

  onModuleInit() {
    this.add('clone',{
      projectId:requiredId.optional(),typeId:requiredId.optional(),priorityId:requiredId.optional(),
      parentId:clearableId,assigneeId:clearableId,title:createIssueSchema.shape.title.optional(),description:issueDescriptionSchema.optional(),
      includeAttachments:flag,includeAssignee:flag,includeCustomFields:flag,
    },async (context,{projectId,...config})=>{
        const source = current(context);
        const target = projectId ? await this.project(context,projectId) : source.projectId;
        if (config.parentId) await context.readIssue(config.parentId);
        await context.created(await this.copies.cloneForAutomation(context.actor,source,target,config));
      });
    this.add('link',{type:issueLinkTypeSchema,targetKey:issueKeySchema},async (context,config)=>{
      const issue = current(context);
      const peer = await this.reader.find(context.actor,{key:config.targetKey},context.tx.client);
      await context.readIssue(peer.id);
      await this.links.create(context.actor,issue.key,{type:config.type,targetKey:peer.key});
    });
    this.add('delete-link',{linkId:requiredId.optional(),type:issueLinkTypeSchema.optional(),targetKey:issueKeySchema.optional()},
      async (context,config)=>{
        const issue = current(context);
        let targetId: string|undefined;
        if (config.targetKey) {
          const target = await this.reader.find(context.actor,{key:config.targetKey},context.tx.client);
          await context.readIssue(target.id);
          targetId = target.id;
        }
        await this.links.removeMatching(context.actor,issue.key,{id:config.linkId,type:config.type,targetId},
          {owner:context.owner,projectIds:projectIds(context)});
      }, config=>{
        if (!config.linkId && !config.type && !config.targetKey) throw invalidConfiguration();
      });
    this.add('log-work',{duration,startedAt:createWorklogSchema.shape.startedAt.optional(),comment:optionalWithoutDefault(createWorklogSchema.shape.comment)},
      async (context,config)=>{
        const {id} = current(context);
        const fields = parse(createWorklogSchema,{seconds:config.duration,startedAt:config.startedAt??new Date().toISOString(),comment:config.comment});
        await this.worklogs.add(context.actor,{id},fields);
      });
    this.add('manage-watcher',{operation:z.enum(['add','remove']),userId:requiredId},async (context,config)=>{
      const issue = current(context);
      await this.activity.setWatching(context.actor,issue.key,config.operation==='add',config.userId);
      await domainAudit(context,'issue-extras.watchers.manage',issue.projectId,issue.id,'automation/manage-watcher');
    });
    this.add('delete-issue',{},async context=>{
      const issue = current(context);
      await this.issues.remove(context.actor,issue.key,{onDeleted:context.deleted});
      await domainAudit(context,'issue.delete',issue.projectId,issue.id,'automation/delete-issue');
    });
    this.add('delete-comment',{commentId:commentReference},async (context,config)=>{
      const issue = current(context);
      const comment = await this.comment(context,issue,config.commentId);
      await this.activity.removeComment(context.actor,issue.key,comment.id);
    });
    this.add('edit-comment',{commentId:commentReference,body:issueCommentTextSchema},async (context,config)=>{
      const issue = current(context);
      const comment = await this.comment(context,issue,config.commentId);
      await this.activity.editComment(context.actor,issue.key,comment.id,{body:config.body,version:comment.version});
    });
    this.add('delete-attachment',{attachmentId:requiredId.optional(),pattern:filenamePattern.optional()},async (context,config)=>{
      const issue = current(context);
      if (config.attachmentId) await this.attachments.remove(context.actor,issue.key,config.attachmentId);
      else {
        const pattern = config.pattern!;
        await patternMatch(context.tx,'',pattern);
        await this.attachments.removeMatching(context.actor,issue.key,async (tx,name)=>!!await patternMatch(tx,name,pattern));
      }
    }, config=>{
      if (Boolean(config.attachmentId)===Boolean(config.pattern)) throw invalidConfiguration();
    });
    this.add('create-version',{projectId:requiredId.optional(),name:nameSchema,description:createVersionSchema.shape.description,startDate:date,releaseDate:date},
      async (context,{projectId,...config})=>{
        const id = await this.project(context,projectId);
        const version = await this.releases.create(context.actor,id,parse(createVersionSchema,config));
        await domainAudit(context,'releases.manage',id,version.id,'automation/create-version');
      }, config=>{
        validateLiteralDateOrder(config.startDate,config.releaseDate);
      });
    this.add('release-version',{projectId:requiredId.optional(),versionId:versionReference.optional(),moveToId:requiredId.optional(),releaseDate:date},
      async (context,{projectId,versionId,...config})=>{
        const project = await this.project(context,projectId);
        const id = await this.version(context,project,versionId);
        await this.releases.state(context.actor,project,id,'release',parse(releaseVersionSchema,config));
        await domainAudit(context,'releases.manage',project,id,'automation/release-version');
      });
    this.add('unrelease-version',{projectId:requiredId.optional(),versionId:versionReference},async (context,config)=>{
      const project = await this.project(context,config.projectId);
      const id = await this.version(context,project,config.versionId);
      await this.releases.state(context.actor,project,id,'unrelease');
      await domainAudit(context,'releases.manage',project,id,'automation/unrelease-version');
    });
    this.add('create-sprint',{boardId:boardIdSchema,name:nameSchema.max(30),goal:createSprintSchema.shape.goal,startDate:date,endDate:date},
      async (context,{boardId,...config})=>{
        const board = await this.boards.readable(context.owner,boardId,context.tx.client);
        scoped(context,board.projectId);
        await this.sprints.create(context.actor,board.id,parse(createSprintSchema,config));
      }, config=>{
        if (config.startDate && !config.endDate) throw invalidConfiguration();
        validateLiteralDateOrder(config.startDate,config.endDate);
      });
  }

  onModuleDestroy() {
    for (const unregister of this.unregister) unregister();
  }

  private async project(context: Context, target?: string) {
    const projectId = target ?? context.projectId;
    if (!projectId) throw targetNeeded();
    scoped(context,projectId);
    await this.access.requireProject(context.owner,'project.view',projectId,context.tx.client,undefined,'read');
    return projectId;
  }

  private async version(context: Context, project: string, reference?: string) {
    await this.access.requireProject(context.actor,'releases.manage',project,context.tx.client);
    if (reference && idSchema.safeParse(reference).success) return reference;
    const match = reference === undefined ? 'NOT released AND NOT archived' : 'lower(name)=lower($2)';
    const {rows:[version]} = await context.tx.client.query<{id:string}>(
      'SELECT id FROM release_versions WHERE project_id=$1 AND '+match+' ORDER BY position DESC LIMIT 1',
      reference === undefined ? [project] : [project,reference],
    );
    if (!version) throw missing();
    return version.id;
  }

  private async comment(context: Context, {id:issueId,projectId}: {id:string;projectId:string}, selection: string) {
    let id = selection;
    if (selection==='first' || selection==='last') {
      const direction = selection==='first'?'ASC':'DESC';
      const {rows:[target]}=await context.tx.client.query<{id:string}>(
        `WITH audiences AS MATERIALIZED (
           SELECT ${commentSubjectKeys('$2','$4')} AS owner_keys,${commentSubjectKeys('$3','$4')} AS actor_keys
         )
         SELECT c.id FROM audiences CROSS JOIN issue_comments c WHERE c.issue_id=$1
           AND ${commentAudienceSql('c','audiences.owner_keys')} AND ${commentAudienceSql('c','audiences.actor_keys')}
         ORDER BY c.created_at ${direction},c.id ${direction} LIMIT 1`,
        [issueId,context.owner.id,context.actor.id,projectId],
      );
      if (!target) throw missing();
      id = target.id;
    }
    const [comment] = await this.activity.notificationComments(context.owner,[{id,issueId}],context.tx.client);
    if (!comment) throw missing();
    return comment;
  }
}

@Module({imports:[IssuesModule,IssueOperationsModule,BoardsModule,ReleasesModule,WorklogModule],providers:[DomainActions]})
export class AutomationDomainModule {}
