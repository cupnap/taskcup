import {Controller,Delete,Get,HttpCode,Inject,Patch,Post,Req} from '@nestjs/common';
import {taskcupPipeline, formLinkSchema,formVersionSchema,idSchema,issueFormAttachSchema,issueFormCopySchema,issueFormSchema,issueFormWriteSchema,
  issueKeySchema,pageResultSchema,pageSchema} from '@taskcup/shared';
import {z} from 'zod';
import {Require,UnscopedParams,parse,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {IssueForms} from './issue-forms';
import {FormScopeErrors} from './scope';

const empty=z.object({}).strict();
const revision=z.object({version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number)).pipe(formVersionSchema))}).strict();

@Controller('issues/:issueKey/forms')
@Require('forms.read','issueKey')
@FormScopeErrors()
export class IssueFormsController {
  constructor(@Inject(IssueForms) private readonly forms:IssueForms) {}

  @Get()
  @ApiResponse(pageResultSchema(issueFormSchema))
  list(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(pageSchema) query:unknown) {
    return this.forms.list(req.actor,{key},parse(pageSchema,query));
  }

  @Get('templates')
  @ApiResponse(pageResultSchema(formLinkSchema))
  templates(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(pageSchema) query:unknown) {
    return this.forms.templates(req.actor,{key},parse(pageSchema,query));
  }

  @Post()
  @Require('forms.edit','issueKey')
  @ApiResponse(issueFormSchema)
  attach(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiBody(issueFormAttachSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.attach(req.actor,{key},parse(issueFormAttachSchema,body));
  }

  @Patch(':responseId')
  @UnscopedParams('responseId')
  @Require('forms.edit','issueKey')
  @ApiResponse(issueFormSchema)
  update(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiParam('responseId',idSchema) id:unknown,@ApiBody(issueFormWriteSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.update(req.actor,{key},parse(idSchema,id),parse(issueFormWriteSchema,body));
  }

  @Post('copy')
  @Require('forms.edit','issueKey')
  @ApiResponse(issueFormSchema)
  copy(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiBody(issueFormCopySchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.copy(req.actor,{key},parse(issueFormCopySchema,body));
  }

  @Delete(':responseId')
  @HttpCode(204)
  @UnscopedParams('responseId')
  @Require('forms.edit','issueKey')
  remove(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiParam('responseId',idSchema) id:unknown,@ApiQuery(revision) query:unknown) {
    return this.forms.remove(req.actor,{key},parse(idSchema,id),parse(revision,query).version);
  }
}
