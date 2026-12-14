import {Controller,Get,Header,Inject,Req,Res} from '@nestjs/common';
import {idSchema,issueKeySchema,localeSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {preferredRequestLocale} from '../../core/request-locale';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiMediaType,ApiParam,ApiQuery,ApiResponse,ApiResponseMedia} from '../../core/api-schema';
import {attachmentDisposition,attachmentStream} from '../issues';
import {IssueForms} from './issue-forms';
import {writeFormPdf,writeFormXlsx} from './response-documents';
import {FormScopeErrors} from './scope';

const formats=z.enum(['pdf','xlsx']);
const querySchema=z.object({language:localeSchema.optional()}).strict();
const binary=z.string();
const media={pdf:'application/pdf',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};

@Controller('issues/:issueKey/forms/:responseId/export')
@Require('forms.read','issueKey')
@FormScopeErrors()
export class IssueFormExportsController {
  constructor(@Inject(IssueForms) private readonly forms:IssueForms) {}

  @Get(':format')
  @FixedReadQuota('One rendered form response')
  @UnscopedParams('responseId','format')
  @Header('Cache-Control','private, no-store')
  @Header('Content-Security-Policy',"default-src 'none'; sandbox")
  @ApiMediaType(media.pdf)
  @ApiResponse(z.string())
  @ApiResponseMedia({[media.pdf]:binary,[media.xlsx]:binary})
  async download(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiParam('responseId',idSchema) id:unknown,@ApiParam('format',formats) format:unknown,
    @ApiQuery(querySchema) query:unknown,@Res({passthrough:true}) res:Response) {
    const requested=parse(querySchema,query).language;
    const language=requested??req.actor.language??preferredRequestLocale(req,'en')??'en';
    const selected=parse(formats,format);
    const result=await this.forms.exportResponse(req.actor,{key},parse(idSchema,id));
    const render=selected==='pdf'?writeFormPdf:writeFormXlsx;
    const fileName=Array.from(result.key+' - '+result.form.name.replace(/[/\\\p{Cc}\p{Cs}]/gu,'_')).slice(0,180).join('')+'.'+selected;
    return attachmentStream(render(result.key,result.form,language),{
      type:media[selected],disposition:attachmentDisposition({name:fileName,preview:false}),
    },res);
  }
}
