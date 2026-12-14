import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,formAnswersSchema,formStatusSchema,idSchema,issueKeySchema,type FormAnswers} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse} from '../../core';
import {registerAutomationAction,registerAutomationFormAnswers,type AutomationActionContext} from '../automation';
import {IssueReader} from '../issues';
import {formMissing} from './fields';
import {IssueForms} from './issue-forms';
import {FormReferences,scopedFormAnswers,scopedFormFields} from './references';

const selectedIds=taskcupPipeline(taskcupPipeline(z.string().max(3699).transform(text=>text.toLowerCase().split(',')))
  .pipe(z.array(idSchema).min(1).max(100).refine(ids=>new Set(ids).size===ids.length)));
const attachConfig=z.object({templateId:idSchema.optional(),templateIds:selectedIds.optional(),answers:z.string().optional()}).strict()
  .refine(({templateId,templateIds,answers})=>Boolean(templateId)!==Boolean(templateIds) && (!answers || !!templateId));
const copyConfig=z.object({sourceIssueKey:issueKeySchema,sourceFormId:idSchema.optional(),sourceFormIds:selectedIds.optional()}).strict();
const oneCopySelection=({sourceFormId,sourceFormIds}:{sourceFormId?:string;sourceFormIds?:string[]})=>!sourceFormId || !sourceFormIds;
const statusConfig=z.object({formId:idSchema.optional(),templateId:idSchema.optional(),status:formStatusSchema}).strict();
const expression=z.string().min(5).refine(value=>{
  const start=value.indexOf('{{');
  return start>=0 && value.indexOf('}}',start+2)>start+2;
});
const dynamic=(schema:z.ZodType<string>)=>taskcupUnion([schema,expression]);
const copyDraft=copyConfig.extend({sourceIssueKey:dynamic(issueKeySchema),sourceFormId:dynamic(idSchema).optional()})
  .refine(oneCopySelection);
const oneStatusTarget=({formId,templateId}:{formId?:string;templateId?:string})=>Boolean(formId)!==Boolean(templateId);
const statusDraft=statusConfig.extend({formId:dynamic(idSchema).optional()}).refine(oneStatusTarget);
type Config=Readonly<Record<string,string>>;

function parseAnswers(text:string|undefined):FormAnswers|undefined {
  if (text===undefined || !text.trim()) return undefined;
  let json:unknown;
  try { json=JSON.parse(text); }
  catch { throw new ApiError(400,'INVALID_INPUT','Form values must be a JSON object'); }
  return parse(formAnswersSchema,json);
}

@Injectable()
export class FormsAutomation implements OnModuleInit,OnModuleDestroy {
  private cleanup:(()=>void)[]=[];
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,@Inject(IssueForms) private readonly forms:IssueForms,
    @Inject(FormReferences) private readonly references:FormReferences) {}

  onModuleInit() {
    this.cleanup=[
      registerAutomationFormAnswers(this.db,async (client,readers,projectId,fields,answers)=>{
        for (const reader of readers) {
          const visible=await this.references.available(client,reader,projectId,fields);
          fields=scopedFormFields(fields,visible);
          answers=scopedFormAnswers(fields,answers);
        }
        return answers;
      }),
      registerAutomationAction('forms.attach',(context,config)=>this.attach(context,config),config=>{
        const {answers}=parse(attachConfig,config);
        if (!answers?.includes('{{')) parseAnswers(answers);
      },this.db),
      registerAutomationAction('forms.copy',(context,config)=>this.copy(context,config),config=>{parse(copyDraft,config);},this.db),
      registerAutomationAction('forms.status',(context,config)=>this.status(context,config),config=>{parse(statusDraft,config);},this.db),
    ];
  }

  onModuleDestroy() {
    for (const remove of this.cleanup) remove();
  }

  private async target({tx,owner,rule,issue}:AutomationActionContext) {
    if (!issue || !rule.projectId || issue.projectId!==rule.projectId)
      throw new ApiError(400,'AUTOMATION_TARGET','A work item in the rule’s project is required');
    await this.access.requireProject(owner,'forms.edit',issue.projectId,tx.client,issue.id,'write');
    await this.access.requireProject(owner,'issue.edit',issue.projectId,tx.client,issue.id,'write');
    return issue;
  }

  private async attach(context:AutomationActionContext,config:Config) {
    const {templateId,templateIds,answers}=parse(attachConfig,config);
    const selector={id:(await this.target(context)).id};
    const {tx,actor}=context;
    const values=parseAnswers(answers);
    for (const id of templateIds??[templateId!.toLowerCase()]) {
      const version=await this.forms.templateVersion(tx,actor,selector,id);
      await this.forms.attachInTransaction(tx,actor,selector,{templateId:id,version,answers:values});
    }
  }

  private async copy(context:AutomationActionContext,config:Config) {
    const {sourceIssueKey,sourceFormId,sourceFormIds}=parse(copyConfig.refine(oneCopySelection),config);
    const selector={id:(await this.target(context)).id};
    const {tx,actor,owner}=context;
    const source=await this.reader.find(owner,{key:sourceIssueKey},tx.client);
    await this.access.requireProject(owner,'forms.read',source.projectId,tx.client,source.id,'read');
    await this.access.requireProject(actor,'forms.read',source.projectId,tx.client,source.id,'read');
    const ids=sourceFormIds??(sourceFormId?[sourceFormId]:null);
    const {rows}=await tx.client.query<{id:string;version:number}>(`SELECT id,version FROM issue_forms
      WHERE issue_id=$1 AND ($2::uuid[] IS NULL OR id=ANY($2)) ORDER BY created_at,id LIMIT 101`,[source.id,ids]);
    if (!rows.length || (ids && rows.length!==ids.length)) throw formMissing();
    if (rows.length>100) throw new ApiError(400,'AUTOMATION_LIMIT','Too many forms to copy in one rule step');
    for (const form of rows) await this.forms.copyInTransaction(tx,actor,selector,{
      sourceIssueKey,sourceFormId:form.id,version:form.version,
    });
  }

  private async status(context:AutomationActionContext,config:Config) {
    const {formId,templateId,status}=parse(statusConfig.refine(oneStatusTarget),config);
    const issue=await this.target(context);
    const {tx,owner,actor}=context;
    const {rows}=await tx.client.query<{id:string;version:number;status:string}>(`SELECT id,version,status FROM issue_forms
      WHERE issue_id=$1 AND (id=$2 OR template_id=$3) ORDER BY created_at,id LIMIT 101`,
    [issue.id,formId??null,templateId??null]);
    if (!rows.length) throw formMissing();
    if (rows.length>100) throw new ApiError(400,'AUTOMATION_LIMIT','Too many forms to change in one rule step');
    if (status==='locked' || rows.some(form=>form.status==='locked'))
      await this.access.requireProject(owner,'forms.manage',issue.projectId,tx.client,undefined,'write');
    for (const form of rows)
      await this.forms.updateInTransaction(tx,actor,{id:issue.id},form.id,{version:form.version,status});
  }
}
