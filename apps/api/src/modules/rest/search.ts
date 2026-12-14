import {Get, HttpCode, Inject, Post, Req, Res, UseFilters} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber,searchPageSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {Database,parse,ReadOnly,Require,type ActorRequest} from '../../core';
import {EstimateReadWork,pageReadWork} from '../../core/api-admission';
import {ApiBody,ApiQuery,ApiResponse} from '../../core/api-schema';
import {emptyRestQuery,jiraPage,jiraPageFields,jiraPageQuery,restItems,RestV3} from '../../core/rest-api';
import {IssueReader,publicIssueIds,restIssueExtensionKeys,restIssueSchema,selectionFields} from '../issues';
import {Projects} from '../projects';
import {ClientSignal,QueryBusyFilter,QueryService} from '../query';

const jql = z.string().max(8192).regex(/^[^\0]*$/).default('');
const field = z.string().max(80).regex(/^-?(?:\*(?:all|navigable)|[A-Za-z][A-Za-z0-9_-]*)$/);
const fields = field.array().max(100).optional();
const searchQuery = jiraPageQuery.extend({
  jql,fields:taskcupPipeline(taskcupPipeline(z.string().max(4096).transform(value=>value.split(','))).pipe(field.array().max(100))).optional(),
});
const searchBody = z.object({
  jql,fields,
  startAt:taskcupNumber().int().nonnegative().max(9_999_999_999).optional(),
  maxResults:taskcupNumber().int().min(1).max(100).default(50),
  nextPageToken:jiraPageQuery.shape.nextPageToken,
}).strict();
const searchResult = z.object({issues:restIssueSchema.array(),...jiraPageFields,nextPageToken:z.string().optional()});

@RestV3('search')
@Require('query.search')
@UseFilters(QueryBusyFilter)
export class RestIssueSearch {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(QueryService) private readonly query:QueryService,
    @Inject(IssueReader) private readonly issues:IssueReader,
  ) {}

  @Get()
  @EstimateReadWork(req=>pageReadWork(req.query.maxResults,Number(req.query.startAt) || 0))
  @ApiResponse(searchResult)
  list(@Req() req:ActorRequest,@ApiQuery(searchQuery) query:unknown,@ClientSignal() signal:AbortSignal) {
    return this.search(req,parse(searchQuery,query),signal);
  }

  @Post()
  @HttpCode(200)
  @ReadOnly()
  @EstimateReadWork(req=>{const input=parse(searchBody,req.body);return pageReadWork(input.maxResults,input.startAt);})
  @ApiResponse(searchResult)
  post(@Req() req:ActorRequest,@ApiBody(searchBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    parse(emptyRestQuery,query);
    return this.search(req,parse(searchBody,body),signal);
  }

  private async search(req:ActorRequest,input:z.output<typeof searchBody>,signal:AbortSignal) {
    const {items,nextCursor,...page} = await jiraPage(this.db,req,input,async ({limit,cursor,count})=>{
      const query = {q:input.jql,limit,cursor};
      if (!count) return this.query.rows(req.actor,query,signal);
      const {count:total,...result} = await this.query.page(req.actor,query,signal);
      return {...result,total};
    },true,input.jql);
    const result = await this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return this.issues.bulk(req.actor,items.map(({id})=>id),client,restIssueExtensionKeys(input.fields));
    });
    const byId = new Map(result.items.map(issue=>[issue.id,issue]));
    const issues = items.flatMap(({id})=>{
      const issue = byId.get(id);
      return issue ? [selectionFields(issue,input.fields)] : [];
    });
    return {...page,issues:await publicIssueIds(this.db.pool,issues),...(nextCursor && {nextPageToken:nextCursor})};
  }
}

const userQuery = jiraPageQuery.extend({query:searchPageSchema.shape.q});
const person = z.object({accountId:z.string(),displayName:z.string(),active:z.boolean()});

@RestV3('')
@Require('permission-directory.people.browse')
export class RestUserSearch {
  constructor(@Inject(Database) private readonly db:Database,@Inject(Projects) private readonly projects:Projects) {}

  @Get('user/search')
  @ApiResponse(person.array())
  list(@Req() req:ActorRequest,@ApiQuery(userQuery) query:unknown,@Res({passthrough:true}) res:Response) {
    return this.search(req,parse(userQuery,query),res);
  }

  @Get('users/search')
  @ApiResponse(person.array())
  listAll(@Req() req:ActorRequest,@ApiQuery(jiraPageQuery) query:unknown,@Res({passthrough:true}) res:Response) {
    return this.search(req,parse(jiraPageQuery,query),res);
  }

  private async search(req:ActorRequest,input:z.output<typeof userQuery>,res:Response) {
    const page = await jiraPage(this.db,req,input,options=>
      this.projects.candidates(req.actor,{...options,q:input.query},undefined,true),false);
    return restItems({...page,items:page.items.map(({id,name,active})=>({accountId:id,displayName:name,active:active!==false}))},res);
  }
}
