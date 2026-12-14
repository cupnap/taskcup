import {Controller,Get,Header,HttpCode,Inject,Post,Req,Res,UseFilters} from '@nestjs/common';
import {formExportJobSchema,formExportRequestSchema,idSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse,ApiBody,ApiMediaType,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {attachmentDisposition,attachmentStream} from '../issues';
import {ClientSignal,QueryBusyFilter} from '../query';
import {BulkFormExportDownload} from './bulk-export-download';
import {BulkFormExports} from './bulk-export-service';
import {preferredRequestLocale} from '../../core/request-locale';
import {FormScopeErrors} from './scope';

const empty=z.object({}).strict();
const excel='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@Controller('projects/:projectId/forms/exports')
@Require('forms.manage','projectId')
@UseFilters(QueryBusyFilter)
@FormScopeErrors()
export class BulkFormExportsController {
  constructor(@Inject(BulkFormExports) private readonly exports:BulkFormExports,
    @Inject(BulkFormExportDownload) private readonly downloads:BulkFormExportDownload) {}

  @Post()
  @HttpCode(202)
  @ApiAdditionalResponse(400,404,429)
  @ApiResponse(formExportJobSchema)
  enqueue(@Req() req:ActorRequest,@ApiBody(formExportRequestSchema) body:unknown,@ApiQuery(empty) query:unknown,
    @ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    const request=parse(formExportRequestSchema,body);
    request.language??=req.actor.language??preferredRequestLocale(req,'en')??'en';
    return this.exports.enqueue(req.actor,req.scope!.projectId!,request,signal);
  }

  @Get(':exportId')
  @UnscopedParams('exportId')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(formExportJobSchema)
  status(@Req() req:ActorRequest,@ApiParam('exportId',idSchema) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.exports.status(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Get(':exportId/file')
  @ManualReadQuota()
  @UnscopedParams('exportId')
  @Header('Cache-Control','private, no-store')
  @Header('Content-Security-Policy',"default-src 'none'; sandbox")
  @ApiMediaType(excel)
  @ApiAdditionalResponse(404,409,422,429)
  @ApiResponse(z.string())
  async download(@Req() req:ActorRequest,@ApiParam('exportId',idSchema) id:unknown,@ApiQuery(empty) query:unknown,
    @Res({passthrough:true}) res:Response,@ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    const projectId=req.scope!.projectId!;
    const exportId=parse(idSchema,id);
    const input=await chargeRead(req,()=>this.downloads.file(req.actor,projectId,exportId,signal),{
      rows:value=>value.rows,dispose:value=>{value.workbook.destroy();},
    });
    return attachmentStream(input.workbook,{
      type:excel,disposition:attachmentDisposition({name:'form-responses.xlsx',preview:false}),
    },res);
  }
}
