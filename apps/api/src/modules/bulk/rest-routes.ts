import {z} from 'zod';
import {Header,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {ApiError,Database,notFound,parse,ReadOnly,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiDocumentBody,ApiQuery,ApiResponse} from '../../core/api-schema';
import {resolveRestIds} from '../../core/rest-ids';
import {emptyRestQuery,RestV3} from '../../core/rest-api';
import {errorLocale} from '../../core/request-locale';
import {
  RestIssueCreation,RestIssueMetadata,restBulkCreateBody,restBulkCreateResponse,restBulkFetchBody,
  restBulkFetchResponse,restIssueCreateBody,restIssueExtensionKeys,selectionFields,publicIssueIds,
} from '../issues';
import {BulkIssueBatches} from './issue-batches';

@RestV3('issue')
export class RestBulkIssuesController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(BulkIssueBatches) private readonly batches:BulkIssueBatches,
    @Inject(RestIssueCreation) private readonly creation:RestIssueCreation,
    @Inject(RestIssueMetadata) private readonly metadata:RestIssueMetadata,
  ) {}

  @Post('bulk')
  @Require('bulk.change')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(restBulkCreateResponse)
  @ApiAdditionalResponse(400,403,404,409,429)
  async create(@Req() req:ActorRequest,@ApiDocumentBody(restBulkCreateBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {issueUpdates} = parse(restBulkCreateBody.extend({issueUpdates:z.array(z.unknown()).min(1).max(50)}),body);
    const {items} = await this.batches.createBatch(req.actor,true,issueUpdates,async raw=>{
      const input = parse(restIssueCreateBody,raw);
      return {input,projectId:await this.creation.project(req.actor,input)};
    },(tx,actor,projectId,{input})=>this.creation.createItem(actor,projectId,input,tx));
    const issues = items.flatMap(({issue})=>issue ? [issue] : []);
    const errors = items.flatMap(({index,errorCode,status})=>errorCode ? [{
      failedElementNumber:index,status:status ?? 400,
      elementErrors:errorCode==='NOT_FOUND' ? notFound().localized(errorLocale(req)) :
        {error:{code:errorCode,message:'Issue could not be created'}},
    }] : []);
    if (!issues.length) {
      if (errors.every(({status})=>status===404)) throw notFound();
      throw new ApiError(400,'INVALID_INPUT','No issues could be created',{errors});
    }
    return {issues,errors};
  }

  @Post('bulkfetch')
  @ReadOnly()
  @Require('bulk.view')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(restBulkFetchResponse)
  async fetch(@Req() req:ActorRequest,@ApiBody(restBulkFetchBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const input = parse(restBulkFetchBody,body);
    const refs = await resolveRestIds(this.db.pool,'issues',input.issueIdsOrKeys);
    const {enriched,issueErrors} = await this.batches.fetchBatch(req.actor,refs,async (found,client)=>{
      const enriched = await this.metadata.enrich(found.items.map(issue=>selectionFields(issue,input.fields)),input,client,req.actor);
      const issueErrors = input.issueIdsOrKeys.flatMap((issueIdOrKey,index)=>found.positions.has(index) ? [] : [{
        issueIdOrKey,error:{code:'NOT_FOUND',message:'Issue not found'},
      }]);
      return {enriched,issueErrors};
    },restIssueExtensionKeys(input.fields));
    const issues = (await publicIssueIds(this.db.pool,enriched)).sort((left,right)=>Number(left.id)-Number(right.id));
    return {issues,issueErrors};
  }
}
