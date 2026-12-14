import {Inject,Injectable} from '@nestjs/common';
import type {Actor,FormAnswers,FormSubmission,FormTemplate} from '@taskcup/shared';
import {type Transaction} from '../../core';
import {Issues,recordIssueChanges} from '../issues';
import {formIssueInput,mappedSprintValue,validateFormAnswers} from './fields';
import {publishFormSubmission} from './automation-state';
import {FormReferences} from './references';

@Injectable()
export class FormSubmissions {
  constructor(@Inject(Issues) private readonly issues:Issues,@Inject(FormReferences) private readonly references:FormReferences) {}

  async create(tx:Transaction,reporter:Actor,form:FormTemplate,input:FormSubmission & {collectorContext?:string},exposeIssue:boolean,
    submitterId:string|null,validated?:FormAnswers,addFiles?:(tx:Transaction,issueId:string)=>Promise<void>) {
    const answers=validated??await validateFormAnswers(tx.client,form.fields,input.answers,true);
    await this.references.validateAnswers(tx.client,reporter,form.projectId,form.typeId,form.fields,answers);
    const body=formIssueInput(form.fields,answers,form.typeId);
    const sprint=mappedSprintValue(form.fields,answers);
    if (input.collectorContext) {
      const environment=body.extensions?.environment;
      body.extensions={...body.extensions,environment:typeof environment==='string' && environment?
        environment+'\n\n'+input.collectorContext:input.collectorContext};
    }
    const created=await this.issues.createInTransaction(tx,reporter,form.projectId,body,async issueId=>{
      if (sprint) await this.references.assignSprint(tx,reporter,{id:issueId,projectId:form.projectId,type:{subtask:false}},sprint);
      await addFiles?.(tx,issueId);
      const status=form.lockOnSubmit?'locked':'submitted';
      const {rows:[row]}=await tx.client.query<{id:string}>(`INSERT INTO issue_forms
        (issue_id,template_id,name,description,fields,answers,status,lock_on_submit,submitter_email,submitter_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [issueId,form.id,form.name,form.description,JSON.stringify(form.fields),JSON.stringify(answers),status,form.lockOnSubmit,input.email??null,submitterId]);
      const actorId=submitterId??reporter.id;
      await publishFormSubmission(tx,{projectId:form.projectId,issueId,actorId,formId:row!.id,templateId:form.id,status,formVersion:1});
      await recordIssueChanges(tx,{id:issueId,projectId:form.projectId},actorId,[{field:'forms',before:null,after:{name:form.name,status}}]);
    },{suppressMentions:!exposeIssue});
    return {submitted:true as const,...(exposeIssue && !('hiddenBySecurity' in created.result)?{issueKey:created.result.key}:{})};
  }
}
