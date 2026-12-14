import {aiJobLanguage,tqlTextMatch} from '@taskcup/shared';
import {Inject, Injectable, Module} from '@nestjs/common';
import {aiJobSchema, aiSemanticSearchInputSchema, aiSemanticSearchOutputSchema, idSchema,
  issueActivityItemSchema, issueKeySchema, issueLinkSchema, pageResultSchema, pageSchema,
  queryGlobalSearchSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError} from '../../core';
import {AiJobs, featureModule as AiModule} from '../ai';
import {IssueActivity, IssueHierarchy, IssueLinks, IssueReader, featureModule as IssuesModule} from '../issues';
import {QueryService, featureModule as QueryModule} from '../query';
import {issueRef, issueResult, searchResult} from './issue-results';
import {taskcupTool, type TaskcupTool} from './tools';

const relations = z.enum(['links', 'children', 'activity']);
const graphInput = pageSchema.extend({issueKey: issueKeySchema, relation: relations.default('links'),
  limit: pageSchema.shape.limit.refine(size => size <= 20, 'Use a page size of 20 or less').default(10)});
const anchorSchema = issueResult.pick({id: true, projectId: true, key: true, title: true,
  author: true, assignee: true, parentId: true});
const literal = (text: string) => '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
const graphResult = z.object({
  issue: anchorSchema,
  relations: z.discriminatedUnion('kind', [
    pageResultSchema(issueLinkSchema).extend({kind: z.literal('links')}),
    pageResultSchema(issueRef).extend({kind: z.literal('children')}),
    pageResultSchema(issueActivityItemSchema).extend({kind: z.literal('activity')}),
  ]),
});
const semanticJob = aiJobSchema.extend({feature:z.literal('semanticSearch'),output:aiSemanticSearchOutputSchema.nullable()});

@Injectable()
export class TeamworkTools {
  readonly tools: TaskcupTool[];

  constructor(@Inject(AccessService) access: AccessService, @Inject(IssueReader) reader: IssueReader,
    @Inject(IssueLinks) links: IssueLinks, @Inject(IssueHierarchy) hierarchy: IssueHierarchy,
    @Inject(IssueActivity) activity: IssueActivity, @Inject(QueryService) query: QueryService,
    @Inject(AiJobs) jobs:AiJobs) {
    this.tools = [
      taskcupTool({name: 'getWorkGraphContext', group: 'read', action: 'issue.view', idempotent: true,
        description: 'Read a visible Taskcup issue, its author, assignee and visible parent ID, and one page of links, children or activity.',
        input: graphInput, output: graphResult,
        run: async (actor, {issueKey, relation, ...page}) => {
          const {id, projectId, key, title, author, assignee, parentId: parent, archivedAt} = await reader.findReadable(actor, {key: issueKey});
          const parentId = parent && await reader.canRead(actor, parent, null, false, undefined, Boolean(archivedAt)) ? parent : null;
          const issue = {id, projectId, key, title, author, assignee, parentId};
          if (relation === 'links') return {issue, relations: {kind: relation, ...await links.list(actor, key, page)}};
          if (relation === 'children') return {issue, relations: {kind: relation, ...await hierarchy.children(actor, key, page, false)}};
          // Activity uses the same field and worklog visibility as the issue activity view.
          const data = await activity.activity(actor, key, page);
          return {issue, relations: {kind: relation, ...data, items: data.items.map(item => issueActivityItemSchema.parse(item))}};
        }}),
      taskcupTool({name: 'searchTaskcupWork', group: 'search', action: 'query.search', idempotent: true,
        description: 'Find up to 20 visible Taskcup issues by an issue key or plain text. Results include a matching excerpt when available.',
        input: queryGlobalSearchSchema, output: searchResult.pick({items: true}),
        run: async (actor, {text}) => {
          if (!await access.can(actor, 'query.search')) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
          const issueKey = issueKeySchema.safeParse(text);
          const q = issueKey.success ? 'key = ' + literal(issueKey.data) : tqlTextMatch('text',text);
          const {items} = await query.rows(actor, {q, limit: 20});
          return {items};
        }}),
      taskcupTool({name:'searchTaskcupSemantically',group:'search',action:'ai.use',idempotent:false,
        description:'Start a search by meaning across visible Taskcup issues, linked Git activity and web-link metadata. Uses AI credits when sources are available. Poll getTaskcupSemanticSearch for the result.',
        input:aiSemanticSearchInputSchema,output:semanticJob,
        run:async (actor,input)=>{
          if (!await access.can(actor,'ai.use')) throw new ApiError(403,'FORBIDDEN','Permission denied');
          return jobs.createFromMcp(actor,{feature:'semanticSearch',language:aiJobLanguage(actor.language),...input});
        }}),
      taskcupTool({name:'getTaskcupSemanticSearch',group:'search',action:'ai.use',idempotent:true,
        description:'Read the status and visible results of a semantic search started with your credential.',
        input:z.object({jobId:idSchema}).strict(),output:semanticJob,
        run:(actor,{jobId})=>jobs.read(actor,jobId,'mcp')}),
    ];
  }
}

@Module({imports: [IssuesModule, QueryModule, AiModule], providers: [TeamworkTools], exports: [TeamworkTools]})
export class TeamworkToolsModule {}
