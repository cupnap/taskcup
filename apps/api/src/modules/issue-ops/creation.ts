import {commentIssueAudience} from '../../core/comment-audience';
import {Controller, Inject, Injectable, Post, Req} from '@nestjs/common';
import {taskcupPipeline,
  createIssueSchema, idSchema, issueComponentSchema, issueHierarchyLevel, issueKeySchema, issueLinkTypeSchema,
  mentionRanges, storyPointsSchema, type Actor, type Action, type Issue, type IssueLinkType,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, visibleIssues, type ActorRequest, type Transaction} from '../../core';
import {ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {requireLiveMutationToken} from '../../core/token-admission';
import {
  commentAudienceSql, issueCreationResultSchema, issueResponseSchema, IssueAttachments, IssueHierarchy, IssueLinks, IssueReader, IssueScopeErrors, Issues, IssueTransitionPolicy, recordIssueChanges,
} from '../issues';
import {clonePrefixes} from './clone-locales';

const empty = z.object({}).strict();
const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const title = createIssueSchema.shape.title;
const cloneSchema = z.object({
  title:title.optional(),
  includeAttachments:z.boolean().optional(),
  includeLinks:z.boolean().optional(),
  includeChildren:z.boolean().optional(),
  includeSprint:z.boolean().optional(),
  includeAssignee:z.boolean().optional(),
  includeCustomFields:z.boolean().optional(),
  includeComments:z.boolean().optional(),
}).strict();
const splitSchema = z.object({
  title, description:createIssueSchema.shape.description,
  storyPoints:storyPointsSchema.optional(),
  sourceStoryPoints:storyPointsSchema.optional(),
  sprintId:id.nullable().optional(),
}).strict();
const linkedSchema = z.object({
  projectId:id.optional(), type:issueLinkTypeSchema, issue:createIssueSchema.omit({captcha:true}),
}).strict();

type Source = Omit<Issue,'actions'|'descriptionDocument'>;
type CloneOptions = z.infer<typeof cloneSchema>;
type AutomationCloneOptions = Pick<CloneOptions,'title'|'includeAssignee'|'includeAttachments'|'includeCustomFields'> &
  Pick<z.infer<typeof createIssueSchema>,'description'|'typeId'|'priorityId'|'parentId'|'assigneeId'>;
type SplitOptions = z.infer<typeof splitSchema>;
type LinkedOptions = z.infer<typeof linkedSchema>;
const missingIssue = () => new ApiError(404,'NOT_FOUND','Issue not found');
const cloneTooLarge = () => new ApiError(422,'ISSUE_OPS_COPY_LIMIT','Copy this work item in smaller groups');
const descendantsLimit = 100;
const linksLimit = 200;

function copyDescription(source: Pick<Issue,'description'|'mentions'>) {
  const known = new Set(source.mentions?.map(({id}) => id));
  let description = source.description;
  for (const range of mentionRanges(description).reverse()) {
    if (known.has(range.id)) continue;
    description = description.slice(0,range.start) + '@…' + description.slice(range.end);
  }
  return description;
}

function cloneTitle(actor: Actor, source: Pick<Issue,'title'>) {
  const prefix = clonePrefixes[actor.language ?? 'en'];
  return (prefix + source.title).slice(0,255).replace(/\p{Cs}$/u,'');
}

@Injectable()
export class IssueCreation {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
    @Inject(IssueTransitionPolicy) private readonly policy: IssueTransitionPolicy,
    @Inject(IssueLinks) private readonly links: IssueLinks,
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
  ) {}

  private async withSource<T>(actor: Actor, key: string, action: Action, targetId: string | undefined,
    work: (tx: Transaction, source: Source, destinationId: string) => Promise<T>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const initial = await this.reader.find(actor,{key},client);
      const destinationId = targetId ?? initial.projectId;
      const projects = [...new Set([initial.projectId,destinationId])].sort();
      for (const projectId of projects) await lockProjectIssueConfiguration(client,projectId);
      await this.access.lockPermissionChanges(client,'shared');
      for (const projectId of projects) await this.access.lockProjectArchive(client,projectId);
      await this.access.requireProject(actor,action,initial.projectId,client,initial.id);
      await this.access.requireProject(actor,'issue.create',destinationId,client);
      await this.policy.lockSchemeForUpdate(destinationId,client);
      for (const projectId of projects) await this.hierarchy.lockProject(client,projectId);
      const source = await this.reader.find(actor,{id:initial.id},client,true);
      if (source.projectId !== initial.projectId) throw missingIssue();
      await this.access.requireProject(actor,action,source.projectId,client,source.id);
      await requireLiveMutationToken(client,actor,source.projectId);
      if (destinationId !== source.projectId) await requireLiveMutationToken(client,actor,destinationId);
      return work(tx,source,destinationId);
    });
  }

  private async duplicate(tx: Transaction, actor: Actor, source: Omit<Issue,'actions'>, settings: {
    title: string; parentId: string | null; description?: z.infer<typeof createIssueSchema.shape.description>;
    copyAssignee?: boolean; copyCustomFields?: boolean; storyPoints?: number | null;
    destination?: Pick<AutomationCloneOptions,'typeId'|'priorityId'|'assigneeId'> & {projectId:string};
  }) {
    const {rows:[raw]} = await tx.client.query<{security_level_id: string | null; protected: boolean}>(
      'SELECT security_level_id,effective_issue_security_level(security_level_id) IS NOT NULL AS protected FROM issues WHERE id=$1',[source.id],
    );
    const projectId = settings.destination?.projectId ?? source.projectId;
    const local = projectId===source.projectId;
    const target = settings.destination;
    let assigneeId = target?.assigneeId !== undefined ? target.assigneeId : settings.copyAssignee ? source.assigneeId ?? undefined : undefined;
    if (raw?.protected && target) {
      if (!local || target.typeId!==source.typeId || settings.parentId!==source.parentId) throw missingIssue();
      if (assigneeId && assigneeId!==source.assigneeId && !(await this.access.readersOfIssue(
        {projectId:source.projectId,issueId:source.id},[assigneeId],tx.client,
      )).length) throw missingIssue();
      assigneeId ??= null;
    }
    const extensions: Record<string, unknown> = {};
    const {components,fixVersions,affectedVersions,customFields,storyPoints,targetDates} = source.extensions ?? {};
    if (targetDates) extensions.targetDates = targetDates;
    if (local && customFields && settings.copyCustomFields) extensions.customFields = customFields;
    const points = settings.storyPoints === undefined ? storyPoints : settings.storyPoints;
    if (points !== undefined) extensions.storyPoints = points;
    if (local && components) extensions.components = parse(z.array(issueComponentSchema),components)
      .filter(component => !component.archived).map(({id}) => id);
    const fixed = Array.isArray(fixVersions) ? fixVersions as string[] : [];
    const affected = Array.isArray(affectedVersions) ? affectedVersions as string[] : [];
    if (local && (fixed.length || affected.length)) {
      const {rows} = await tx.client.query<{id: string}>(
        'SELECT id FROM release_versions WHERE project_id=$1 AND NOT archived AND id=ANY($2::uuid[])',
        [source.projectId,[...fixed,...affected]],
      );
      const active = new Set(rows.map(({id}) => id));
      extensions.fixVersions = fixed.filter(id => active.has(id));
      extensions.affectedVersions = affected.filter(id => active.has(id));
    }
    const copy = await this.issues.create(actor,projectId,{
      title:settings.title, description:settings.description ?? copyDescription(source), parentId:settings.parentId,
      typeId:target?.typeId ?? (local ? source.typeId : undefined),
      priorityId:target?.priorityId ?? (local ? source.priorityId : undefined),
      dueDate:source.dueDate, labels:source.labels,
      assigneeId,extensions,
    },{copiedValues:true,securityLevelId:local?raw?.security_level_id:undefined,suppressMentions:settings.description === undefined});
    if ('hiddenBySecurity' in copy) throw missingIssue();
    return copy;
  }

  private async descendants(tx: Transaction, actor: Actor, root: Source) {
    const visible = visibleIssues(this.access,actor);
    const {rows} = await tx.client.query<{id: string; parentId: string}>(
      `WITH RECURSIVE visible AS NOT MATERIALIZED (${visible.sql}), picked(id,parent_id,depth) AS (
        SELECT id,parent_id,1 FROM visible WHERE parent_id=$${visible.values.length+1} AND project_id=$${visible.values.length+2}
        UNION ALL
        SELECT v.id,v.parent_id,p.depth+1 FROM picked p JOIN visible v ON v.parent_id=p.id WHERE p.depth<2
      )
      SELECT id,parent_id AS "parentId" FROM picked ORDER BY depth,id LIMIT ${descendantsLimit+1}`,
      [...visible.values,root.id,root.projectId],
    );
    if (rows.length > descendantsLimit) throw cloneTooLarge();
    if (rows.length) await tx.client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[rows.map(({id}) => id)]);
    return rows;
  }

  private async copyLinks(tx: Transaction, actor: Actor, copies: ReadonlyMap<string,Issue>) {
    const visible = visibleIssues(this.access,actor);
    const {rows} = await tx.client.query<{sourceId:string; targetId:string; sourceKey:string; targetKey:string; type:IssueLinkType; reverse:IssueLinkType}>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}), endpoints AS (
        SELECT source_id,target_id,kind FROM issue_links WHERE source_id=ANY($${visible.values.length+1}::uuid[])
        UNION SELECT source_id,target_id,kind FROM issue_links WHERE target_id=ANY($${visible.values.length+1}::uuid[])
      )
      SELECT s.id AS "sourceId",t.id AS "targetId",sp.key||'-'||s.number AS "sourceKey",tp.key||'-'||t.number AS "targetKey",
        lt.outward_key AS type,lt.inward_key AS reverse
      FROM endpoints e JOIN issue_link_types lt ON lt.outward_key=e.kind AND lt.retired_at IS NULL
      JOIN visible s ON s.id=e.source_id JOIN projects sp ON sp.id=s.project_id
      JOIN visible t ON t.id=e.target_id JOIN projects tp ON tp.id=t.project_id
      LIMIT ${linksLimit+1}`, [...visible.values,[...copies.keys()]],
    );
    if (rows.length > linksLimit) throw cloneTooLarge();
    for (const link of rows) {
      const source = copies.get(link.sourceId);
      const target = copies.get(link.targetId);
      if (source) await this.links.create(actor,source.key,{type:link.type,targetKey:target?.key ?? link.targetKey});
      else if (target) await this.links.create(actor,target.key,{type:link.reverse,targetKey:link.sourceKey});
    }
  }

  private async copyComments(tx: Transaction, actor: Actor, sourceId: string, copy: Issue) {
    await this.access.requireProject(actor,'issue.comment',copy.projectId,tx.client,copy.id);
    // These are existing comments. Keep attribution and avoid generating fresh mentions.
    await tx.client.query(
      `WITH ${commentIssueAudience('$3','$1')}
       INSERT INTO issue_comments(issue_id,author_id,body,body_doc,body_plain,unchecked_mentions,created_at,edited_at,
         visibility_kind,visibility_target,visibility_project_id)
       SELECT $2,c.author_id,c.body,c.body_doc,c.body_plain,c.unchecked_mentions,c.created_at,c.edited_at,
         c.visibility_kind,c.visibility_target,c.visibility_project_id FROM issue_comments c
       WHERE c.issue_id=$1 AND ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}`,[sourceId,copy.id,actor.id],
    );
  }

  private async copySprint(tx: Transaction, actor: Actor, copy: Issue, sourceId: string, wanted?: string) {
    const {client} = tx;
    const sprintId = wanted ?? (await client.query<{id: string | null}>(
      'SELECT board_sprint_id AS id FROM issues WHERE id=$1',[sourceId],
    )).rows[0]?.id;
    if (!sprintId) return;
    if (issueHierarchyLevel(copy.type) !== 0)
      throw new ApiError(400,'SUBTASK_SPRINT_INHERITED','Only a standard work item can have its own sprint');
    await this.access.requireProject(actor,'board.view',copy.projectId,client,undefined,'read');
    await this.access.requireProject(actor,'board.rank',copy.projectId,client);
    const {rows:[sprint]} = await client.query<{status:string}>(
      'SELECT status FROM board_sprints WHERE id=$1 AND project_id=$2',[sprintId,copy.projectId],
    );
    if (!sprint) throw new ApiError(404,'NOT_FOUND','Sprint not found');
    if (sprint.status === 'completed') throw new ApiError(409,'SPRINT_COMPLETED','Sprint is completed');
    await client.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[copy.id,sprintId]);
    await recordIssueChanges(tx,copy,actor.id,[{field:'sprint',before:null,after:sprintId}]);
  }

  clone(actor: Actor, key: string, input: CloneOptions) {
    return this.withSource(actor,key,'issue-ops.clone',undefined,async (tx,root) => {
      const {client} = tx;
      const descendants = input.includeChildren ? await this.descendants(tx,actor,root) : [];
      const source = await this.reader.detail(actor,{id:root.id},client);
      const rootCopy = await this.duplicate(tx,actor,source,{
        title:input.title ?? cloneTitle(actor,source), parentId:source.parentId,
        copyAssignee:input.includeAssignee, copyCustomFields:input.includeCustomFields,
      });
      const copies = new Map([[root.id,rootCopy]]);
      for (const child of descendants) {
        const original = await this.reader.detail(actor,{id:child.id},client);
        const copy = await this.duplicate(tx,actor,original,{
          title:original.title, parentId:copies.get(child.parentId)!.id,
          copyAssignee:input.includeAssignee, copyCustomFields:input.includeCustomFields,
        });
        copies.set(child.id,copy);
      }
      for (const [from,copy] of copies) {
        if (input.includeAttachments) await this.attachments.clone(tx,actor,copy.projectId,from,copy.id);
        if (input.includeComments) await this.copyComments(tx,actor,from,copy);
        if (input.includeSprint) await this.copySprint(tx,actor,copy,from);
      }
      if (input.includeLinks) await this.copyLinks(tx,actor,copies);
      await this.links.create(actor,rootCopy.key,{type:'clones',targetKey:root.key});
      tx.publish({type:'issue-ops.cloned',payload:{actorId:actor.id,projectId:root.projectId,issueId:rootCopy.id}});
      return this.reader.detail(actor,{id:rootCopy.id},client);
    });
  }

  cloneForAutomation(actor: Actor, source: Omit<Issue,'actions'>, projectId: string, input: AutomationCloneOptions) {
    return this.withSource(actor,source.key,'issue-ops.clone',projectId,async (tx,root) => {
      if (source.id!==root.id || source.projectId!==root.projectId) throw missingIssue();
      const local=source.projectId===projectId;
      const typeId=input.typeId??(local?source.typeId:(await tx.client.query<{id:string}>(
        'SELECT id FROM issue_types WHERE project_id=$1 AND catalogue_id=$2 AND available',[projectId,source.type.catalogueId??null],
      )).rows[0]?.id);
      const priorityId=input.priorityId??(local?source.priorityId:(await tx.client.query<{id:string}>(
        'SELECT id FROM project_issue_priorities WHERE project_id=$1 AND id=$2',[projectId,source.priorityId],
      )).rows[0]?.id);
      const copy = await this.duplicate(tx,actor,source,{
        title:input.title ?? cloneTitle(actor,source),
        parentId:input.parentId!==undefined ? input.parentId : local ? source.parentId : null,
        description:input.description,copyAssignee:input.includeAssignee ?? local, copyCustomFields:input.includeCustomFields ?? true,
        destination:{projectId,typeId,priorityId,assigneeId:input.assigneeId},
      });
      if (input.includeAttachments) await this.attachments.clone(tx,actor,copy.projectId,source.id,copy.id,source.projectId);
      tx.publish({type:'issue-ops.cloned',payload:{actorId:actor.id,projectId:copy.projectId,issueId:copy.id}});
      return copy.id;
    });
  }

  split(actor: Actor, key: string, input: SplitOptions) {
    return this.withSource(actor,key,'issue-ops.split',undefined,async (tx,root) => {
      const source = await this.reader.detail(actor,{id:root.id},tx.client);
      const copy = await this.duplicate(tx,actor,source,{
        title:input.title, parentId:source.parentId, description:input.description,
        copyCustomFields:true, storyPoints:input.storyPoints ?? null,
      });
      if (input.sprintId) await this.copySprint(tx,actor,copy,root.id,input.sprintId);
      if (input.sourceStoryPoints !== undefined)
        await this.issues.update(actor,{id:root.id},{extensions:{storyPoints:input.sourceStoryPoints}});
      await this.links.create(actor,copy.key,{type:'relates',targetKey:root.key});
      tx.publish({type:'issue-ops.split',payload:{actorId:actor.id,projectId:root.projectId,issueId:copy.id}});
      return this.reader.detail(actor,{id:copy.id},tx.client);
    });
  }

  createLinked(actor: Actor, key: string, input: LinkedOptions) {
    return this.withSource(actor,key,'issue-ops.linked-create',input.projectId,async (tx,source,projectId) => {
      const {result} = await this.issues.createInTransaction(tx, actor, projectId, input.issue, async id => {
        const created = await this.reader.find(actor, {id}, tx.client);
        await this.links.create(actor, source.key, {type:input.type,targetKey:created.key});
      });
      return result;
    });
  }
}

@Controller('issues/:issueKey')
@IssueScopeErrors()
export class IssueCreationController {
  constructor(@Inject(IssueCreation) private readonly creation: IssueCreation) {}

  @Post('clone')
  @Require('issue-ops.clone','issueKey')
  @ApiResponse(issueResponseSchema)
  clone(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiBody(cloneSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.creation.clone(req.actor,key,parse(cloneSchema,body));
  }

  @Post('split')
  @Require('issue-ops.split','issueKey')
  @ApiResponse(issueResponseSchema)
  split(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiDocumentBody(splitSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.creation.split(req.actor,key,parse(splitSchema,body));
  }

  @Post('create-linked')
  @Require('issue-ops.linked-create','issueKey')
  @ApiResponse(issueCreationResultSchema)
  createLinked(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string,
    @ApiDocumentBody(linkedSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.creation.createLinked(req.actor,key,parse(linkedSchema,body));
  }
}
