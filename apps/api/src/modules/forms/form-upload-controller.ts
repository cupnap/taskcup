import {Controller,Header,Inject,Injectable,Patch,Post,Req,UploadedFiles,UseInterceptors,
  type CallHandler,type ExecutionContext,type NestInterceptor} from '@nestjs/common';
import {AnyFilesInterceptor} from '@nestjs/platform-express';
import {taskcupPipeline, collectorFormSubmissionSchema,formSubmissionResultSchema,formSubmissionSchema,formUploadCaptchaHeader,idSchema,issueFormSchema,issueFormWriteSchema,
  issueKeySchema} from '@taskcup/shared';
import type {Request} from 'express';
import {rm} from 'node:fs/promises';
import {z} from 'zod';
import {Public,Require,UnscopedParams,parse,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiBodyMediaType,ApiRequestHeaders,ApiParam,ApiQuery,ApiResponse,ApiSecurity} from '../../core/api-schema';
import {boundedEncryptedUploadStaging} from '../issues';
import {formInputError} from './fields';
import type {FormUpload} from './form-attachments';
import {PublicForms,uploadCaptchaSchema,type FormUploadAdmission} from './public-intake';
import {FormScopeErrors} from './scope';
import {IssueForms} from './issue-forms';

const idSchemaLower=taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const empty=z.object({}).strict();
const maxSubmissionBytes=100*1024;
const maxFilesPerSubmission=10;
const multipart=z.object({submission:z.string().max(maxSubmissionBytes)
  .describe('JSON form submission without attachment IDs. Send uploaded files as parts named by the corresponding attachment field UUID.')}).strict();
const multipartDocs=multipart.catchall(z.string().describe('Binary file part named by its attachment field UUID.'));
type UploadRequest=Request & {formUpload:FormUploadAdmission};

@Injectable()
export class FormUploadInterceptor implements NestInterceptor {
  constructor(@Inject(PublicForms) private readonly forms:PublicForms,
    @Inject(IssueForms) private readonly issueForms:IssueForms) {}

  private async target(request:UploadRequest & ActorRequest) {
    const {responseId,issueKey,collectorFormId,shareFormId}=request.params;
    if (responseId) return this.issueForms.uploadTarget(request.actor,{key:parse(issueKeySchema,issueKey)},parse(idSchemaLower,responseId));
    const id=parse(idSchemaLower,collectorFormId??shareFormId);
    const admission=await this.forms.admitUploads(id,request,collectorFormId?'collector':'share').catch((error:unknown)=>{
      request.res?.setHeader('Connection','close');
      throw error;
    });
    request.formUpload=admission;
    const fields=admission.intake.initial.fields.filter(field=>field.kind==='attachment').map(field=>field.id);
    return {fields,limit:admission.limit};
  }

  async intercept(context:ExecutionContext,next:CallHandler) {
    const request=context.switchToHttp().getRequest<UploadRequest & ActorRequest>();
    if (!request.is('multipart/form-data')) throw formInputError('Submit form files as multipart form data');
    const {fields:allowed,limit}=await this.target(request);
    const fields=new Set(allowed);
    const Multipart=AnyFilesInterceptor({
      storage:boundedEncryptedUploadStaging(limit),defParamCharset:'utf8',
      limits:{fileSize:limit+1,files:maxFilesPerSubmission,fields:1,parts:maxFilesPerSubmission+2,
        fieldSize:maxSubmissionBytes,fieldNameSize:36},
      fileFilter(_req,file,callback) {
        if (!fields.has(file.fieldname)) return callback(formInputError('A file was sent for an unavailable attachment field'),false);
        return callback(null,true);
      },
    });
    return new Multipart().intercept(context,next);
  }
}

async function processMultipart<T>(body:unknown,query:unknown,files:FormUpload[],work:(input:unknown)=>Promise<T>) {
  try {
    parse(empty,query);
    const {submission}=parse(multipart,body);
    let input:unknown;
    try {input=JSON.parse(submission);}
    catch {throw formInputError('Provide a JSON form submission');}
    return await work(input);
  } finally {
    await Promise.all(files.map(file=>rm(file.path,{force:true})));
  }
}

@Controller('forms/share')
@Public()
export class ShareFormUploadsController {
  constructor(@Inject(PublicForms) private readonly forms:PublicForms) {}

  @Post(':shareFormId/submit-with-files')
  @UnscopedParams('shareFormId')
  @UseInterceptors(FormUploadInterceptor)
  @ApiSecurity({},{cookieAuth:[]})
  @ApiRequestHeaders({[formUploadCaptchaHeader]:uploadCaptchaSchema.optional()})
  @ApiBodyMediaType('multipart/form-data')
  @ApiResponse(formSubmissionResultSchema)
  @ApiAdditionalResponse(404,409,413,422,429)
  @Header('Cache-Control','no-store')
  upload(@Req() request:UploadRequest,@ApiParam('shareFormId',idSchemaLower) id:unknown,@ApiBody(multipartDocs) body:unknown,
    @ApiQuery(empty) query:unknown,@UploadedFiles() files:FormUpload[] = []) {
    return processMultipart(body,query,files,input=>this.forms.submit(parse(idSchemaLower,id),request,
      parse(formSubmissionSchema,input),'share',{admission:request.formUpload,files}));
  }
}

@Controller('forms/collector')
@Public({anonymous:true})
export class CollectorFormUploadsController {
  constructor(@Inject(PublicForms) private readonly forms:PublicForms) {}

  @Post(':collectorFormId/submit-with-files')
  @UnscopedParams('collectorFormId')
  @UseInterceptors(FormUploadInterceptor)
  @ApiRequestHeaders({'x-taskcup-collector':z.string().max(1024),[formUploadCaptchaHeader]:uploadCaptchaSchema})
  @ApiBodyMediaType('multipart/form-data')
  @ApiResponse(formSubmissionResultSchema)
  @ApiAdditionalResponse(404,409,413,422,429)
  @Header('Cache-Control','no-store')
  upload(@Req() request:UploadRequest,@ApiParam('collectorFormId',idSchemaLower) id:unknown,@ApiBody(multipartDocs) body:unknown,
    @ApiQuery(empty) query:unknown,@UploadedFiles() files:FormUpload[] = []) {
    return processMultipart(body,query,files,input=>this.forms.submit(parse(idSchemaLower,id),request,
      parse(collectorFormSubmissionSchema,input),'collector',{admission:request.formUpload,files}));
  }
}

@Controller('issues/:issueKey/forms')
@Require('forms.edit','issueKey')
@FormScopeErrors()
export class IssueFormUploadsController {
  constructor(@Inject(IssueForms) private readonly forms:IssueForms) {}

  @Patch(':responseId/with-files')
  @UnscopedParams('responseId')
  @UseInterceptors(FormUploadInterceptor)
  @ApiBodyMediaType('multipart/form-data')
  @ApiResponse(issueFormSchema)
  @ApiAdditionalResponse(404,409,413,422)
  @Header('Cache-Control','no-store')
  update(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiParam('responseId',idSchemaLower) id:unknown,
    @ApiBody(multipartDocs) body:unknown,@ApiQuery(empty) query:unknown,@UploadedFiles() files:FormUpload[]=[]) {
    return processMultipart(body,query,files,input=>this.forms.updateWithUploads(req.actor,{key},parse(idSchemaLower,id),
      parse(issueFormWriteSchema,input),files));
  }
}
