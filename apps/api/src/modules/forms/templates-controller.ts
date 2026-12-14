import {Controller,Delete,Get,Inject,Patch,Post,Req} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,
  formListQuerySchema,formReferenceOptionSchema,formReferenceQuerySchema,formTemplatePatchSchema,formTemplateResultSchema,
  formTemplateSchema,formTemplateSummarySchema,formVersionSchema,idSchema,pageResultSchema,projectResultSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Require,UnscopedParams,parse,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {Projects} from '../projects';
import {FormTemplates} from './store';
import {FormScopeErrors} from './scope';
import {FormReferences} from './references';

const empty=z.object({}).strict();
const revision=z.object({
  version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number)).pipe(formVersionSchema)),
}).strict();

@Controller('projects/:projectId/forms')
@Require('forms.manage','projectId')
@FormScopeErrors()
export class FormTemplatesController {
  constructor(@Inject(FormTemplates) private readonly templates:FormTemplates,@Inject(Projects) private readonly projects:Projects,
    @Inject(FormReferences) private readonly references:FormReferences) {}

  @Get()
  @Require('forms.read','projectId')
  @ApiResponse(pageResultSchema(taskcupUnion([formTemplateResultSchema,formTemplateSummarySchema])))
  list(@Req() req:ActorRequest,@ApiQuery(formListQuerySchema) query:unknown) {
    return this.templates.browse(req.actor,req.scope!.projectId!,parse(formListQuerySchema,query));
  }

  @Get('context')
  @Require('forms.read','projectId')
  @ApiResponse(projectResultSchema)
  context(@Req() req:ActorRequest,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.projects.detail(req.actor,req.scope!.projectId!,undefined,'forms.read');
  }

  @Get('reference-options')
  @ApiResponse(pageResultSchema(formReferenceOptionSchema))
  referenceOptions(@Req() req:ActorRequest,@ApiQuery(formReferenceQuerySchema) query:unknown) {
    return this.references.options(req.actor,req.scope!.projectId!,parse(formReferenceQuerySchema,query));
  }

  @Get(':formId')
  @UnscopedParams('formId')
  @ApiResponse(formTemplateResultSchema)
  read(@Req() req:ActorRequest,@ApiParam('formId',idSchema) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.templates.detail(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Post()
  @ApiResponse(formTemplateResultSchema)
  create(@Req() req:ActorRequest,@ApiBody(formTemplateSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.templates.save(req.actor,req.scope!.projectId!,parse(formTemplateSchema,body));
  }

  @Patch(':formId')
  @UnscopedParams('formId')
  @ApiResponse(formTemplateResultSchema)
  update(@Req() req:ActorRequest,@ApiParam('formId',idSchema) id:unknown,@ApiBody(formTemplatePatchSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {version,...form}=parse(formTemplatePatchSchema,body);
    return this.templates.save(req.actor,req.scope!.projectId!,form,{id:parse(idSchema,id),version});
  }

  @Delete(':formId')
  @UnscopedParams('formId')
  @ApiResponse(z.object({id:idSchema}))
  remove(@Req() req:ActorRequest,@ApiParam('formId',idSchema) id:unknown,@ApiQuery(revision) query:unknown) {
    return this.templates.remove(req.actor,req.scope!.projectId!,parse(idSchema,id),parse(revision,query).version);
  }
}
