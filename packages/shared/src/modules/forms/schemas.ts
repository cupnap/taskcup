import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck, urlCheck} from '../../validation';
import {emailSchema,idSchema,nameSchema,pageSchema} from '../../common';
import {captchaSchema} from '../identity/schemas';
import {issueKeySchema} from '../issue/schemas';
import type {CustomFieldKind} from '../customfields/schemas';
import {localeSchema} from '../localization/schemas';
import {safePatternSchema} from '../admin-settings/project-keys';

const formId = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));
const text = (max: number) => z.string().max(max).regex(/^[^\0\p{Cs}]*$/u);
export const formVersionSchema = taskcupNumber().int().min(1).max(2147483647);
export const formAccessSchema = z.enum(['limited','organization','public']);
export const formStatusSchema = z.enum(['open','submitted','locked']);
export const formFieldKindSchema = z.enum([
  'text','textarea','number','date','datetime','time','email','url','boolean','select','multiselect','radio','checkboxes',
  'labels','user','multiuser','attachment','table','section','cascade','group','multigroup','parent','sprint',
]);
const mapping = taskcupUnion([z.enum([
  'title','description','dueDate','priorityId','labels','assigneeId','components','fixVersions','affectedVersions',
  'storyPoints','environment','startDate','parentId','sprint','affectedServices',
]),z.object({customFieldId:formId}).strict()]);
const choice = z.object({value:text(255).min(1),label:nameSchema,parent:text(255).min(1).optional()}).strict();
const condition = z.object({
  fieldId:formId,values:z.array(text(255).min(1)).min(1).max(300),mode:z.enum(['any','all']).default('any'),
}).strict();
const length=taskcupNumber().int().min(0).max(20000);
const validation=z.object({
  minLength:length.optional(),maxLength:length.optional(),pattern:safePatternSchema.optional(),
  min:taskcupNumber().finite().optional(),max:taskcupNumber().finite().optional(),
}).strict();
const fieldShape = z.object({
  id:formId,label:nameSchema,help:text(1000).default(''),kind:formFieldKindSchema,
  required:z.boolean().default(false),mapping:mapping.optional(),options:z.array(choice).max(300).default([]),
  condition:condition.optional(),validation:validation.optional(),columns:z.array(nameSchema).min(1).max(10).optional(),
  content:text(20000).optional(),
}).strict();
export const formFieldSchema = fieldShape.superRefine((field,ctx)=>{
  const selection = formChoiceKinds.includes(field.kind);
  if ((selection && !field.options.length) || (!selection && field.options.length) ||
      new Set(field.options.map(option=>option.value)).size!==field.options.length)
    ctx.addIssue({code:'custom',path:['options'],message:'Provide unique options for choice fields'});
  const roots=new Set(field.options.filter(option=>!option.parent).map(option=>option.value));
  if (field.options.some(option=>option.parent!==undefined && (field.kind!=='cascade' || !roots.has(option.parent))))
    ctx.addIssue({code:'custom',path:['options'],message:'Choose a top-level parent for each nested option'});
  if (field.kind==='table' ? !field.columns : field.columns!==undefined)
    ctx.addIssue({code:'custom',path:['columns'],message:'Provide columns for a table field'});
  if (field.kind==='section' ? !field.content?.trim() || field.required || !!field.mapping : field.content!==undefined)
    ctx.addIssue({code:'custom',path:['content'],message:'Provide formatted content for a section'});
  if (field.validation) {
    const {min,max,minLength,maxLength,pattern}=field.validation;
    const numeric=min!==undefined || max!==undefined;
    const textual=minLength!==undefined || maxLength!==undefined || pattern!==undefined;
    if ((numeric && field.kind!=='number') || (textual && !['text','textarea','email','url'].includes(field.kind)) ||
      (min!==undefined && max!==undefined && min>max) ||
      (minLength!==undefined && maxLength!==undefined && minLength>maxLength))
      ctx.addIssue({code:'custom',path:['validation'],message:'Set a valid range for the field type'});
  }
});
const fields = z.array(formFieldSchema).min(1).max(100);
const origin = z.string().trim().max(255).refine(value=>{
  try {
    const url=new URL(value);
    return ['https:','http:'].includes(url.protocol) && url.origin===value &&
      /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(url.hostname);
  } catch { return false; }
},'Provide an HTTP or HTTPS origin with no path');
const issueVersion=z.string().min(1).max(40);
export const formReferenceKindSchema=z.enum(['group','multigroup','parent','sprint']);
export const formReferenceQuerySchema=pageSchema.extend({
  kind:formReferenceKindSchema,typeId:formId,q:text(120).trim().default(''),
}).strict();
export const formReferenceOptionSchema=choice;
export type FormReferenceKind=z.infer<typeof formReferenceKindSchema>;
export type FormReferenceQuery=z.infer<typeof formReferenceQuerySchema>;

export const formExportRequestSchema=z.object({
  templateId:formId.optional(),tql:text(8192).trim().optional(),filterId:formId.optional(),
  language:localeSchema.optional(),
}).strict();
export const formExportJobSchema=z.object({
  id:formId,state:z.enum(['queued','running','completed','failed']),
  errorCode:z.string().nullable(),
});
export type FormExportRequest=z.infer<typeof formExportRequestSchema>;
export type FormExportJob=z.infer<typeof formExportJobSchema>;
export const collectorEnvironmentKeys=['pageUrl','browser','os'] as const;
const environmentFields=z.array(z.enum(collectorEnvironmentKeys)).max(collectorEnvironmentKeys.length)
  .refine(fields=>new Set(fields).size===fields.length);
const collector = z.object({
  origins:z.array(origin).min(1).max(20),buttonText:nameSchema,
  trigger:z.enum(['floating','custom']).optional(),environment:environmentFields.optional(),
}).strict();
const template = z.object({
  name:nameSchema,description:text(2000).default(''),typeId:formId,access:formAccessSchema.default('limited'),
  reporterId:formId.nullable().default(null),fields,enabled:z.boolean().default(true),
  lockOnSubmit:z.boolean().default(false),collector:collector.nullable().default(null),
}).strict();
export const formTemplateSchema = template.superRefine((input,ctx)=>{
  const mappings = input.fields.flatMap(({mapping:value}) => value ?
    [typeof value==='string'?(value==='affectedServices'?'components':value):value.customFieldId] : []);
  if (new Set(input.fields.map(({id})=>id)).size!==input.fields.length || new Set(mappings).size!==mappings.length)
    ctx.addIssue({code:'custom',path:['fields'],message:'Keep field IDs and mapped issue fields unique'});
  if (!input.fields.some(field=>field.kind==='text' && field.mapping==='title' && field.required))
    ctx.addIssue({code:'custom',path:['fields'],message:'Map a required text field to the issue title'});
  const preceding=new Map<string,{field:FormField;depth:number}>();
  for (const [index,field] of input.fields.entries()) {
    let depth=0;
    if (field.condition) {
      const parent=preceding.get(field.condition.fieldId);
      const choices=parent && (parent.field.kind==='boolean' ? ['true','false'] :
        ['select','multiselect','radio','checkboxes'].includes(parent.field.kind) ? parent.field.options.map(option=>option.value) : []);
      depth=(parent?.depth??0)+1;
      if (!choices || depth>3 || field.mapping==='title' || field.condition.values.some(value=>!choices.includes(value)) ||
        new Set(field.condition.values).size!==field.condition.values.length)
        ctx.addIssue({code:'custom',path:['fields',index,'condition'],message:'Choose values from an earlier choice field and nest up to three levels'});
    }
    preceding.set(field.id,{field,depth});
  }
  if (input.access!=='limited' && !input.reporterId)
    ctx.addIssue({code:'custom',path:['reporterId'],message:'Choose a default issue reporter'});
  if (input.collector && input.access!=='public')
    ctx.addIssue({code:'custom',path:['collector'],message:'Collectors require public access'});
});
export const formTemplatePatchSchema = template.extend({version:formVersionSchema}).strict().superRefine((input,ctx)=>{
  const {version:_,...body}=input;
  for (const issue of formTemplateSchema.safeParse(body).error?.issues ?? []) ctx.addIssue({...issue});
});
export const formTemplateResultSchema = template.extend({id:formId,projectId:formId,version:formVersionSchema});
export const formTemplateSummarySchema = formTemplateResultSchema.pick({id:true,name:true,description:true,typeId:true,version:true,enabled:true});
export const formListQuerySchema = pageSchema.extend({available:z.enum(['true','false']).optional()}).strict();
export const formLinkSchema = z.object({
  id:formId,name:nameSchema,description:text(2000),access:formAccessSchema,version:formVersionSchema,
  fields:z.array(fieldShape.omit({mapping:true}).strip()),
});
const answer = taskcupUnion([text(20000),taskcupNumber().finite(),z.boolean(),z.array(text(255)).max(300),
  z.array(z.array(text(1000)).min(1).max(10)).max(100),z.null()]);
export const formAnswersSchema = taskcupRecord(formId, answer).refine(values=>Object.keys(values).length<=100);
export const formUploadCaptchaHeader = 'x-taskcup-form-captcha';
export const formSubmissionSchema = z.object({
  version:formVersionSchema,answers:formAnswersSchema,email:emailSchema.optional(),captcha:captchaSchema.optional(),
}).strict();
export const collectorFormSubmissionSchema = formSubmissionSchema.extend({
  environment:z.object({
    consent:z.literal(true),pageUrl:text(2048).check(urlCheck).optional(),
    browser:z.enum(['Chrome','Edge','Firefox','Safari','Opera','Other']).optional(),
    os:z.enum(['Windows','macOS','Linux','Android','iOS','ChromeOS','Other']).optional(),
  }).strict().optional(),
});
export const formSubmissionResultSchema = z.object({submitted:z.literal(true),issueKey:issueKeySchema.optional()});
export const issueFormSchema = z.object({
  id:formId,templateId:formId,name:nameSchema,description:text(2000),status:formStatusSchema,version:formVersionSchema,
  fields,answers:formAnswersSchema,submitterEmail:emailSchema.nullable(),lockOnSubmit:z.boolean(),
  attachments:z.array(z.object({id:formId,name:z.string()})).optional(),
  submitter:z.object({id:formId,name:nameSchema}).nullable().optional(),
  createdAt:z.string().check(dateTimeCheck),updatedAt:z.string().check(dateTimeCheck),issueVersion:issueVersion.optional(),
});
export const issueFormAttachSchema = z.object({templateId:formId,version:formVersionSchema,answers:formAnswersSchema.optional()}).strict();
export const issueFormWriteSchema = z.object({
  version:formVersionSchema,answers:formAnswersSchema.optional(),status:formStatusSchema.optional(),issueVersion:issueVersion.optional(),
}).strict().refine(input=>input.answers!==undefined || input.status!==undefined);
export const issueFormCopySchema = z.object({sourceIssueKey:issueKeySchema,sourceFormId:formId,version:formVersionSchema}).strict();

export type FormTemplateInput = z.infer<typeof formTemplateSchema>;
export type FormTemplate = z.infer<typeof formTemplateResultSchema>;
export type FormField = z.infer<typeof formFieldSchema>;
export type FormAnswers = z.infer<typeof formAnswersSchema>;
export type FormStatus = z.infer<typeof formStatusSchema>;
export type FormSubmission = z.infer<typeof formSubmissionSchema>;
export type CollectorFormSubmission = z.infer<typeof collectorFormSubmissionSchema>;
export type IssueForm = z.infer<typeof issueFormSchema>;
export type IssueFormAttach = z.infer<typeof issueFormAttachSchema>;
export type IssueFormWrite = z.infer<typeof issueFormWriteSchema>;
export type IssueFormCopy = z.infer<typeof issueFormCopySchema>;

export const formBuiltinKinds: Readonly<Record<string, readonly FormField['kind'][]>> = {
  title:['text'],description:['textarea'],dueDate:['date'],priorityId:['select','radio'],
  labels:['labels','multiselect','checkboxes'],assigneeId:['user'],
  components:['multiselect','checkboxes'],fixVersions:['multiselect','checkboxes'],affectedVersions:['multiselect','checkboxes'],
  storyPoints:['number'],environment:['textarea'],startDate:['date'],
  parentId:['parent'],sprint:['sprint'],affectedServices:['multiselect','checkboxes'],
};
export const formCustomFieldKinds: Readonly<Partial<Record<CustomFieldKind,readonly FormField['kind'][]>>> = {
  text:['text','email','url'],textarea:['textarea'],number:['number'],date:['date'],datetime:['datetime'],
  select:['select','radio'],radio:['select','radio'],multiselect:['multiselect','checkboxes'],
  checkboxes:['multiselect','checkboxes'],labels:['labels','multiselect','checkboxes'],url:['url'],
  user:['user'],users:['multiuser'],version:['select','radio'],versions:['multiselect','checkboxes'],cascade:['cascade'],
  group:['group'],groups:['multigroup'],
};
export const formChoiceKinds:readonly FormField['kind'][] = [
  'select','multiselect','radio','checkboxes','user','multiuser','cascade','group','multigroup','parent','sprint',
];

export function visibleFormFields<T extends Pick<FormField,'id'|'condition'>>(fields:readonly T[],answers:FormAnswers) {
  const visible=new Set<string>();
  return fields.filter(field=>{
    const condition=field.condition;
    if (condition) {
      if (!visible.has(condition.fieldId)) return false;
      const answer=answers[condition.fieldId];
      const values=answer==null?[]:Array.isArray(answer)?answer:[String(answer)];
      const matches=(value:string)=>values.some(item=>item===value);
      if (!(condition.mode==='all'?condition.values.every(matches):condition.values.some(matches))) return false;
    }
    visible.add(field.id);
    return true;
  });
}
