import {restRevision} from '../../core/rest-api';
import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Post,Put,Req,Res,UseFilters} from '@nestjs/common';
import {idSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {anyProject,parse,projectScopeResolver,ReadOnly,registerProjectScope,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiDocumentBody,ApiRequestHeaders,ApiParam,ApiQuery,ApiResponse,ApiRootServer,ApiSecurity,ApiBody} from '../../core/api-schema';
import {EstimateReadWork,pageReadWork} from '../../core/api-admission';
import {JiraTokenRoute} from '../../core/compatibility-auth';
import {commentWriteBudget,featureModule as IssueModule} from '../issues';
import {ClientSignal,featureModule as QueryModule,QueryBusyFilter} from '../query';
import {JiraIssuesService} from './issues';
import {type ApiVersion} from './presentation';
import {
  issueReference,jiraCommentWriteBody,jiraCommentPage,jiraCommentEditBody,jiraCommentResponse,jiraCommentsResponse,
  jiraCommentQuery,jiraIssueQuery,jiraIssueResponse,jiraCreateBody,jiraCreatedResponse,jiraEditBody,jiraSearchBody,
  jiraSearchQuery,jiraSearchResponse,jiraTransitionBody,jiraTransitionQuery,jiraTransitionResponse,type JiraSearch,
} from './schemas';
import {JiraSearchService} from './search';

const issueParam = 'jiraIssueIdOrKey';
const commentParam = 'jiraCommentId';
registerProjectScope(issueParam,(value,db)=>projectScopeResolver(idSchema.safeParse(value).success ? 'issueId' : 'issueKey')!(value,db),issueReference);

function target(req:ActorRequest) {
  return {issueId:req.scope!.issueId!,projectId:req.scope!.projectId!};
}
const deletionQuery = z.object({deleteSubtasks:z.enum(['true','false']).optional()}).strict();
const revisionHeader = () => ApiRequestHeaders({'If-Match':restRevision});
const match = (req:ActorRequest) => parse(restRevision,req.get('If-Match')) as string|undefined;
const respondWithRevision = <T>(res:Response,body:T,version:string|number)=>{
  res.setHeader('ETag','"'+version+'"');
  return body;
};
const estimateSearch=(input:JiraSearch)=>pageReadWork(input.maxResults,input.startAt);
const queryWork=()=>EstimateReadWork(req=>estimateSearch(parse(jiraSearchQuery,req.query)));
const bodyWork=()=>EstimateReadWork(req=>estimateSearch(parse(jiraSearchBody,req.body)));

@JiraTokenRoute()
@ApiRootServer()
@ApiSecurity({jiraTokenBasic:[]},{bearerAuth:[]})
@UseFilters(QueryBusyFilter)
abstract class JiraController {
  protected abstract readonly version:ApiVersion;

  constructor(
    @Inject(JiraIssuesService) protected readonly issues:JiraIssuesService,
    @Inject(JiraSearchService) protected readonly search:JiraSearchService,
  ) {}

  protected readSearch(req:ActorRequest,input:JiraSearch,enhanced:boolean,signal:AbortSignal) {
    return this.search.search(req.actor,this.version,input,enhanced,signal);
  }

}

abstract class JiraLegacyIssueController extends JiraController {
  @Get('search') @Require('query.search') @Header('Cache-Control','private, no-store')
  @queryWork()
  @ApiResponse(jiraSearchResponse) @ApiAdditionalResponse(400,429)
  getSearch(@Req() req:ActorRequest,@ApiQuery(jiraSearchQuery) query:unknown,@ClientSignal() signal:AbortSignal) {
    return this.readSearch(req,parse(jiraSearchQuery,query),false,signal);
  }

  @Post('search') @ReadOnly() @Require('query.search') @HttpCode(200) @Header('Cache-Control','private, no-store')
  @bodyWork()
  @ApiResponse(jiraSearchResponse) @ApiAdditionalResponse(400,429)
  postSearch(@Req() req:ActorRequest,@ApiBody(jiraSearchBody) body:unknown,@ClientSignal() signal:AbortSignal) {
    return this.readSearch(req,parse(jiraSearchBody,body),false,signal);
  }


  @Get('issue/:'+issueParam) @Require('issue.view',issueParam) @ApiResponse(jiraIssueResponse)
  @Header('Cache-Control','private, no-store') @ApiAdditionalResponse(400,404,429)
  async issue(@Req() req:ActorRequest,@ApiQuery(jiraIssueQuery) query:unknown,@Res({passthrough:true}) res:Response) {
    const result = await this.issues.detail(req.actor,this.version,target(req),parse(jiraIssueQuery,query));
    return respondWithRevision(res,result.issue,result.revision);
  }

  @Post('issue') @Require('issue.create',anyProject) @ApiResponse(jiraCreatedResponse)
  @ApiAdditionalResponse(400,403,404,409,422,429)
  createIssue(@Req() req:ActorRequest,@ApiDocumentBody(jiraCreateBody) input:unknown) {
    const {fields:{project,...fields}} = parse(jiraCreateBody,input);
    return this.issues.create(req.actor,this.version,project,fields);
  }

  @Put('issue/:'+issueParam) @Require('issue.edit',issueParam) @HttpCode(204) @revisionHeader()
  @ApiAdditionalResponse(400,403,404,409,422,429)
  updateIssue(@Req() req:ActorRequest,@ApiDocumentBody(jiraEditBody) input:unknown) {
    return this.issues.edit(req.actor,this.version,target(req),parse(jiraEditBody,input).fields,match(req));
  }

  @Delete('issue/:'+issueParam) @Require('issue.delete',issueParam) @HttpCode(204) @revisionHeader()
  @ApiAdditionalResponse(400,403,404,409,429)
  deleteIssue(@Req() req:ActorRequest,@ApiQuery(deletionQuery) input:unknown) {
    const {deleteSubtasks} = parse(deletionQuery,input);
    return this.issues.remove(req.actor,target(req),deleteSubtasks==='true',match(req));
  }

  @Get('issue/:'+issueParam+'/transitions') @Require('issue.view',issueParam)
  @ApiResponse(jiraTransitionResponse) @Header('Cache-Control','private, no-store') @ApiAdditionalResponse(400,404,429)
  transitions(@Req() req:ActorRequest,@ApiQuery(jiraTransitionQuery) query:unknown) {
    return this.issues.availableTransitions(req.actor,target(req),parse(jiraTransitionQuery,query));
  }

  @Post('issue/:'+issueParam+'/transitions') @Require('issue.transition',issueParam) @HttpCode(204) @revisionHeader()
  @ApiAdditionalResponse(400,403,404,409,422,429)
  transition(@Req() req:ActorRequest,@ApiDocumentBody(jiraTransitionBody) body:unknown) {
    const {transition,fields={}} = parse(jiraTransitionBody,body);
    return this.issues.transition(req.actor,this.version,target(req),transition.id,fields,match(req));
  }

  @Get('issue/:'+issueParam+'/comment') @Require('issue.view',issueParam)
  @ApiResponse(jiraCommentsResponse) @Header('Cache-Control','private, no-store') @ApiAdditionalResponse(400,404,429)
  comments(@Req() req:ActorRequest,@ApiQuery(jiraCommentPage) query:unknown) {
    return this.issues.comments(req.actor,this.version,target(req),parse(jiraCommentPage,query));
  }

  @Get('issue/:'+issueParam+'/comment/:'+commentParam) @Require('issue.view',issueParam)
  @UnscopedParams(commentParam) @ApiResponse(jiraCommentResponse) @ApiAdditionalResponse(400,404,429)
  @Header('Cache-Control','private, no-store')
  async comment(@Req() req:ActorRequest,@ApiParam(commentParam,idSchema) id:string,
    @ApiQuery(jiraCommentQuery) query:unknown,@Res({passthrough:true}) res:Response) {
    parse(jiraCommentQuery,query);
    const comment = await this.issues.comment(req.actor,this.version,target(req),parse(idSchema,id));
    return respondWithRevision(res,comment,comment.version);
  }

  @Post('issue/:'+issueParam+'/comment') @Require('issue.comment',issueParam) @ApiResponse(jiraCommentResponse)
  @ApiAdditionalResponse(400,403,404,429)
  addComment(@Req() req:ActorRequest,@ApiDocumentBody(jiraCommentWriteBody) body:unknown) {
    return this.issues.addComment(req.actor,this.version,target(req),parse(jiraCommentWriteBody,body).body);
  }

  @Put('issue/:'+issueParam+'/comment/:'+commentParam) @Require('issue.view',issueParam)
  @commentWriteBudget(commentParam)
  @UnscopedParams(commentParam) @ApiResponse(jiraCommentResponse) @revisionHeader() @ApiAdditionalResponse(400,403,404,409,429)
  async editComment(@Req() req:ActorRequest,@ApiParam(commentParam,idSchema) id:string,
    @ApiDocumentBody(jiraCommentEditBody) body:unknown,@Res({passthrough:true}) res:Response) {
    const comment = await this.issues.editComment(req.actor,this.version,target(req),parse(idSchema,id),parse(jiraCommentEditBody,body),match(req));
    return respondWithRevision(res,comment,comment.version);
  }

  @Delete('issue/:'+issueParam+'/comment/:'+commentParam) @Require('issue.view',issueParam)
  @commentWriteBudget(commentParam)
  @UnscopedParams(commentParam) @HttpCode(204) @revisionHeader() @ApiAdditionalResponse(400,403,404,409,429)
  deleteComment(@Req() req:ActorRequest,@ApiParam(commentParam,idSchema) id:string) {
    return this.issues.deleteComment(req.actor,target(req),parse(idSchema,id),match(req));
  }
}

@Controller('rest/api/2')
class JiraV2Controller extends JiraLegacyIssueController {
  protected readonly version = 2;
}
@Controller('rest/api/3')
class JiraV3Controller extends JiraController {
  protected readonly version = 3;

  @Get('search/jql') @Require('query.search') @Header('Cache-Control','private, no-store')
  @queryWork()
  @ApiResponse(jiraSearchResponse) @ApiAdditionalResponse(400,429)
  getEnhancedSearch(@Req() req:ActorRequest,@ApiQuery(jiraSearchQuery) query:unknown,@ClientSignal() signal:AbortSignal) {
    return this.readSearch(req,parse(jiraSearchQuery,query),true,signal);
  }

  @Post('search/jql') @ReadOnly() @Require('query.search') @HttpCode(200) @Header('Cache-Control','private, no-store')
  @bodyWork()
  @ApiResponse(jiraSearchResponse) @ApiAdditionalResponse(400,429)
  postEnhancedSearch(@Req() req:ActorRequest,@ApiBody(jiraSearchBody) body:unknown,@ClientSignal() signal:AbortSignal) {
    return this.readSearch(req,parse(jiraSearchBody,body),true,signal);
  }
}
@Module({imports:[IssueModule,QueryModule],controllers:[JiraV2Controller,JiraV3Controller],providers:[JiraIssuesService,JiraSearchService]})
export class featureModule {}
