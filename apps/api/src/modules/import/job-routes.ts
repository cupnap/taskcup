import {
  BadRequestException, Controller, Get, Header, HttpCode, Inject, Injectable, PayloadTooLargeException, Post, Put, Req, StreamableFile,
  UploadedFile, UseInterceptors, type CallHandler, type ExecutionContext, type NestInterceptor,
} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {idSchema,importJobReportSchema,importJobSchema,importRunInputSchema,importSettingsSchema} from '@taskcup/shared';
import {z} from 'zod';
import type {Readable} from 'node:stream';
import {ApiError,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiResponse,ApiUpload} from '../../core/api-schema';
import {ImportJobs} from './jobs';

type Stage = {id:string;digest:string;size:number};
type Multipart = {stream:Readable; id?:string};
function scope(request:ActorRequest) {
  return request.params.projectId === undefined ? null : parse(idSchema,request.params.projectId).toLowerCase();
}

@Injectable()
export class ImportUpload implements NestInterceptor {
  constructor(@Inject(ImportJobs) private readonly jobs:ImportJobs) {}

  async intercept(context:ExecutionContext,next:CallHandler) {
    const request = context.switchToHttp().getRequest<ActorRequest>();
    const project = scope(request);
    await this.jobs.requireWrite(request.actor,project);
    if (!request.is('multipart/form-data'))
      throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Upload the import file as multipart/form-data');
    const limits = await this.jobs.settings();
    const jobs = this.jobs;
    const MultipartUpload = FileInterceptor('file',{
      limits:{files:1, fields:1, parts:3, fileSize:limits.maxFileBytes+1, fieldSize:2*1024*1024},
      storage:{
        _handleFile(_req:unknown,file:Multipart,finish:(error:unknown,info?:Stage)=>void) {
          void jobs.stage(request.actor,project,file.stream).then(staged => {
            file.id = staged.id;
            finish(null,staged);
          },finish);
        },
        _removeFile(_req:unknown,file:Multipart,finish:(error?:unknown)=>void) {
          if (file.id) void jobs.removeUpload(file.id).then(() => finish(),finish);
          else finish();
        },
      },
    });
    try {
      return await new MultipartUpload().intercept(context,next);
    } catch (error) {
      if (error instanceof PayloadTooLargeException)
        throw new ApiError(413,'PAYLOAD_TOO_LARGE','Import file exceeds the configured size limit');
      if (error instanceof BadRequestException)
        throw new ApiError(400,'INVALID_INPUT','Invalid multipart upload. Send one file and one config form field');
      throw error;
    }
  }
}

const form = z.object({config:z.string().min(1).describe('JSON import configuration with format, mode, and optional encoding, delimiter, mapping, dateFormat and createUsers')}).strict();
class JobRoutes {
  constructor(protected readonly jobs:ImportJobs) {}

  @Post('jobs') @HttpCode(202) @UseInterceptors(ImportUpload)
  @ApiUpload('file') @ApiResponse(importJobSchema) @ApiAdditionalResponse(413,415,429)
  async submit(@Req() request:ActorRequest,@ApiBody(form) body:unknown,@UploadedFile() upload?:Stage) {
    if (!upload) throw new ApiError(400,'INVALID_INPUT','Select an import file');
    try {
      const {config} = parse(form,body);
      let options:unknown;
      try { options = JSON.parse(config) as unknown; }
      catch { throw new ApiError(400,'INVALID_INPUT','Invalid import configuration'); }
      return await this.jobs.submit(request.actor,scope(request),upload.id,upload.digest,options);
    } catch (error) {
      await this.jobs.removeUpload(upload.id);
      throw error;
    }
  }

  @Get('jobs/:jobId') @UnscopedParams('jobId') @Header('Cache-Control','no-store') @ApiResponse(importJobSchema)
  status(@Req() request:ActorRequest,@ApiParam('jobId',idSchema) id:string) {
    return this.jobs.status(request.actor,scope(request),parse(idSchema,id));
  }

  @Get('jobs/:jobId/report') @UnscopedParams('jobId') @Header('Cache-Control','no-store')
  @ApiResponse(importJobReportSchema) @ApiAdditionalResponse(409)
  async report(@Req() request:ActorRequest,@ApiParam('jobId',idSchema) id:string) {
    const content = await this.jobs.report(request.actor,scope(request),parse(idSchema,id));
    return new StreamableFile(content,{type:'application/json; charset=utf-8',disposition:'attachment; filename="import-report.json"'});
  }

  @Post('jobs/:jobId/cancel') @UnscopedParams('jobId') @HttpCode(200) @ApiResponse(importJobSchema)
  cancel(@Req() request:ActorRequest,@ApiParam('jobId',idSchema) id:string) {
    return this.jobs.cancel(request.actor,scope(request),parse(idSchema,id));
  }

  @Post('jobs/:jobId/run') @UnscopedParams('jobId') @HttpCode(202) @ApiResponse(importJobSchema) @ApiAdditionalResponse(409,429)
  run(@Req() request:ActorRequest,@ApiParam('jobId',idSchema) id:string,@ApiBody(importRunInputSchema.prefault({})) body:unknown) {
    return this.jobs.run(request.actor,scope(request),parse(idSchema,id),body);
  }
}

@Controller('projects/:projectId/imports')
@Require('import.project','projectId')
export class ProjectImportJobs extends JobRoutes {
  constructor(@Inject(ImportJobs) jobs:ImportJobs) { super(jobs); }
}

@Controller('imports')
@Require('import.system')
export class SystemImportJobs extends JobRoutes {
  constructor(@Inject(ImportJobs) jobs:ImportJobs) { super(jobs); }

  @Get('settings') @Header('Cache-Control','no-store') @ApiResponse(importSettingsSchema)
  settings() { return this.jobs.settings(); }

  @Put('settings') @ApiResponse(importSettingsSchema) @ApiAdditionalResponse(409)
  updateSettings(@Req() request:ActorRequest,@ApiBody(importSettingsSchema) body:unknown) {
    return this.jobs.updateSettings(request.actor,body);
  }
}
