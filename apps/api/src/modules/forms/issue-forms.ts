import {Inject,Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import {type Actor,type FormAnswers,type FormField,type FormStatus,type FormTemplate,
  type IssueForm,type IssueFormAttach,type IssueFormCopy,type IssueFormWrite} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName,queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueAttachments,IssueReader,Issues,recordIssueChanges,type IssueConnection,type StagedAttachmentBatch} from '../issues';
import {cascadeSelection,compatibleFormField,formConflict,formInputError,formMissing,mappedFormValues,mappedSprintValue,validateFormAnswers} from './fields';
import {findFormTemplate} from './store';
import {applicableFields} from '../customfields';
import {publishFormSubmission} from './automation-state';
import {registeredPerson} from '../../core/selectable-people';
import {FormReferences,hiddenFormChoices,referenceKind,scopedFormAnswers,scopedFormFields,unavailableFormChoice} from './references';
import {answersForUploads,formAttachmentIds,presentFormAttachments,type AttachmentChoice,type FormUpload} from './form-attachments';

type Selector={key:string}|{id:string};
type IssueRow=Awaited<ReturnType<IssueReader['find']>>;
type ResponseRow=Omit<IssueForm,'createdAt'|'updatedAt'> & {createdAt:Date;updatedAt:Date};
type Page={limit:number;cursor?:string};
const responseColumns=`id,template_id AS "templateId",name,description,status,version,fields,answers,
  (SELECT jsonb_build_object('id',u.id,'name',u.name) FROM users u WHERE u.id=issue_forms.submitter_id AND ${registeredPerson('u')}) AS submitter,
  submitter_email AS "submitterEmail",lock_on_submit AS "lockOnSubmit",created_at AS "createdAt",updated_at AS "updatedAt"`;
type Linked={values:Record<string,unknown>;issueVersion:string;references:Awaited<ReturnType<FormReferences['available']>>};

function present(row:ResponseRow,linked:Linked,includeEmail:boolean,available:ReadonlyMap<string,AttachmentChoice>):IssueForm {
  const fields=scopedFormFields(row.fields,linked.references).filter(field=>{
    const mapping=linkedFieldKey(field);
    return !mapping || Object.hasOwn(linked.values,mapping);
  });
  const answers:FormAnswers={};
  for (const {id} of fields) {
    const answer=row.answers[id];
    if (answer!==undefined) answers[id]=answer;
  }
  if (row.status==='open') for (const field of fields) {
    const id=linkedFieldKey(field);
    if (id && Object.hasOwn(linked.values,id)) {
      const value=linked.values[id] as FormAnswers[string];
      // Old option IDs may have been retired while a historical form snapshot still exists.
      if (value!==null && field.kind==='cascade') {
        const selection=cascadeSelection(field,value);
        answers[field.id]=selection.length?selection:null;
      } else if (value!==null && field.options.length) {
        const choices=new Set(field.options.map(option=>option.value));
        answers[field.id]=Array.isArray(value)
          ? value.filter((option):option is string=>typeof option==='string' && choices.has(option))
          : choices.has(String(value)) ? value : null;
      } else answers[field.id]=value;
    }
  }
  const visibleAnswers=scopedFormAnswers(fields,answers);
  const attachments=presentFormAttachments(fields,visibleAnswers,available);
  return {...row,fields,answers:visibleAnswers,submitterEmail:includeEmail?row.submitterEmail:null,
    ...(attachments.length>0 && {attachments}),
    ...(row.status==='open' && {issueVersion: linked.issueVersion}),
    createdAt:row.createdAt.toISOString(),updatedAt:row.updatedAt.toISOString()};
}

function linkedFieldKey(field:FormField) {
  return typeof field.mapping==='object'?field.mapping.customFieldId:field.mapping;
}

function hiddenReferenceAnswers(row:ResponseRow,visible:readonly FormField[],linked:Linked) {
  const result=new Map<string,string|string[]>();
  const shown=new Map(visible.map(field=>[field.id,field]));
  for (const field of row.fields) {
    if (!shown.has(field.id)) continue;
    const hidden=new Set(hiddenFormChoices(field,shown.get(field.id)).map(option=>option.value));
    if (!hidden.size) continue;
    const key=linkedFieldKey(field);
    const live=row.status==='open' && key ? linked.values[key] : undefined;
    const saved=row.answers[field.id];
    if (typeof live==='string' && hidden.has(live)) result.set(field.id,live);
    else if (typeof saved==='string' && hidden.has(saved)) result.set(field.id,saved);
    else {
      const choices=[...(Array.isArray(live)?live:[]),...(Array.isArray(saved)?saved:[])]
        .filter((id):id is string=>typeof id==='string' && hidden.has(id));
      if (choices.length) result.set(field.id,[...new Set(choices)]);
    }
  }
  return result;
}

@Injectable()
export class IssueForms {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,@Inject(Issues) private readonly issues:Issues,
    @Inject(IssueAttachments) private readonly attachments:IssueAttachments,
    @Inject(FormReferences) private readonly references:FormReferences) {}

  private async attachmentChoices(client:IssueConnection,issueId:string,rows:readonly Pick<ResponseRow,'fields'|'answers'>[]) {
    const ids=[...new Set(rows.flatMap(row=>formAttachmentIds(row.fields,row.answers)))];
    return new Map((await this.attachments.references(client,issueId,ids)).map(file=>[file.id,file]));
  }

  private async validateAttachmentChoices(client:PoolClient,actor:Actor,issue:IssueRow,fields:FormField[],answers:FormAnswers,uploads?:ReadonlySet<string>) {
    const ids=formAttachmentIds(fields,answers).filter(id=>!uploads?.has(id));
    if (!ids.length) return;
    await this.attachments.requireUploads(actor,issue.projectId,client,issue.id);
    const references=await this.attachments.references(client,issue.id,ids);
    if (references.length!==new Set(ids).size) throw formInputError('Choose files attached to this work item');
  }

  private async presentResponse(client:IssueConnection,actor:Actor,issue:IssueRow,row:ResponseRow,includeEmail=true) {
    const linked=await this.linked(client,actor,issue,[row]);
    return present(row,linked,includeEmail,await this.attachmentChoices(client,issue.id,[row]));
  }

  private async linked(client:IssueConnection,actor:Actor,issue:IssueRow,forms:Pick<ResponseRow,'fields'>[]):Promise<Linked> {
    const customIds=[...new Set(forms.flatMap(form=>
      form.fields.flatMap(field=>typeof field.mapping==='object'?[field.mapping.customFieldId]:[])))];
    const keys=new Set(forms.flatMap(form=>form.fields.flatMap(field=>typeof field.mapping==='string'?[field.mapping]:[])));
    const {rows:[row]}=await client.query<{issueVersion:string;storyPoints:number|null;environment:string|null;startDate:string|null;sprint:string|null}>(
      `SELECT updated_at::text AS "issueVersion",story_points AS "storyPoints",environment,start_date::text AS "startDate",board_sprint_id AS sprint
      FROM issues WHERE id=$1`,[issue.id]);
    if (!row) throw formMissing();
    const {issueVersion,...values}=row;
    const custom=customIds.length ? (await client.query<{id:string;value:unknown}>(`SELECT d.id,
      CASE WHEN jsonb_typeof(v.value)='object' THEN to_jsonb(v.text_value) ELSE v.value END AS value
      FROM customfield_definitions d LEFT JOIN customfield_values v ON v.field_id=d.id AND v.issue_id=$1
      WHERE d.id=ANY($2::uuid[]) AND customfield_visible(d,$3,$4)`,[issue.id,customIds,issue.projectId,issue.typeId])).rows : [];
    const {title,description,priorityId,dueDate,labels,assigneeId,parentId}=issue;
    const builtins:Record<string,unknown>={title,description,priorityId,dueDate,labels,assigneeId,parentId,...values};
    if ((keys.has('components') || keys.has('affectedServices')) && await this.access.can(actor,'components.view',{projectId:issue.projectId},client,'read')) {
      const components=(await client.query<{id:string}>('SELECT component_id AS id FROM issue_components WHERE issue_id=$1 ORDER BY component_id',[issue.id])).rows.map(row=>row.id);
      builtins.components=components;
      builtins.affectedServices=components;
    }
    if (keys.has('fixVersions') || keys.has('affectedVersions')) {
      const {rows}=await client.query<{id:string;field:string}>('SELECT version_id AS id,field FROM release_issue_versions WHERE issue_id=$1 ORDER BY version_id',[issue.id]);
      for (const field of ['fixVersions','affectedVersions']) builtins[field]=rows.filter(row=>row.field===field).map(row=>row.id);
    }
    const references=await this.references.available(client,actor,issue.projectId,forms.flatMap(form=>form.fields));
    return {issueVersion,values:{...builtins,...Object.fromEntries(custom.map(value=>[value.id,value.value]))},references};
  }

  async list(actor:Actor,selector:Selector,page:Page) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue=await this.readable(actor,selector,client);
      const result=await queryPage<ResponseRow>(this.db,{sql:`SELECT ${responseColumns} FROM issue_forms WHERE issue_id=$1`,values:[issue.id],
        cursorContext:'issue-forms:'+issue.id,tupleCursor:true},page,{keys:[{column:'createdAt'}],id:{column:'id'}},client);
      const linked=await this.linked(client,actor,issue,result.items);
      const includeEmail=await this.access.can(actor,'forms.edit',{projectId:issue.projectId,issueId:issue.id},client,'read');
      const available=await this.attachmentChoices(client,issue.id,result.items);
      return {...result,items:result.items.map(row=>present(row,linked,includeEmail,available))};
    });
  }

  exportResponse(actor:Actor,selector:Selector,id:string) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue=await this.readable(actor,selector,client);
      const row=await this.response(client,issue.id,id);
      return {key:issue.key,form:await this.presentResponse(client,actor,issue,row,false)};
    });
  }

  async templates(actor:Actor,selector:Selector,page:Page) {
    const issue=await this.readable(actor,selector,this.db.pool);
    const result=await queryPage<Pick<FormTemplate,'id'|'name'|'version'|'description'|'fields'|'access'>>(this.db,{
      sql:`SELECT id,name,description,version,fields,access FROM form_templates
        WHERE project_id=$1 AND type_id=$2 AND enabled AND deleted_at IS NULL`,
      values:[issue.projectId,issue.typeId],cursorContext:'issue-form-templates:'+issue.projectId+':'+issue.typeId,
    },page,byName);
    const available=await this.references.available(this.db.pool,actor,issue.projectId,result.items.flatMap(form=>form.fields));
    return {...result,items:result.items.map(form=>({...form,fields:scopedFormFields(form.fields,available).map(({mapping:_,...field})=>field)}))};
  }

  private async readable(actor:Actor,selector:Selector,client:IssueConnection) {
    const issue=await this.findIssue(actor,selector,client);
    await this.access.requireProject(actor,'forms.read',issue.projectId,client,issue.id,'read');
    return issue;
  }

  private async findIssue(actor:Actor,selector:Selector,client:IssueConnection,lock=false) {
    try {
      return await this.reader.find(actor,selector,client,lock);
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) throw formMissing();
      throw error;
    }
  }

  private async writable(tx:Transaction,actor:Actor,selector:Selector) {
    const {client}=tx;
    await lockIssueConfiguration(client);
    const scope=await this.findIssue(actor,selector,client);
    await lockProjectIssueConfiguration(client,scope.projectId);
    await this.access.lockPermissionChanges(client,'shared');
    await this.access.requireProject(actor,'forms.edit',scope.projectId,client,scope.id,'write');
    await this.access.requireProject(actor,'issue.edit',scope.projectId,client,scope.id,'write');
    await requireLiveMutationToken(client,actor,scope.projectId);
    const issue=await this.findIssue(actor,{id:scope.id},client,true);
    if (issue.projectId!==scope.projectId) throw formConflict();
    return issue;
  }

  private async response(client:IssueConnection,issueId:string,formId:string,lock=false) {
    const {rows:[row]}=await client.query<ResponseRow>(
      `SELECT ${responseColumns} FROM issue_forms WHERE issue_id=$1 AND id=$2${lock?' FOR UPDATE':''}`,[issueId,formId]);
    if (!row) throw formMissing();
    return row;
  }

  private async apply(tx:Transaction,actor:Actor,issue:IssueRow,fields:FormField[],changes:FormAnswers) {
    await this.references.validateAnswers(tx.client,actor,issue.projectId,issue.typeId,fields,changes);
    const mapped=mappedFormValues(fields,changes,true);
    if (Object.keys(mapped).length) {
      if (mapped.parentId===null || typeof mapped.parentId==='string')
        await this.references.lockCounters(tx.client,issue.projectId,mapped.parentId);
      if (mapped.description!==undefined) mapped.descriptionVersion=issue.descriptionVersion;
      await this.issues.update(actor,{id:issue.id},mapped);
    }
    const sprint=mappedSprintValue(fields,changes);
    if (sprint!==undefined) await this.references.assignSprint(tx,actor,issue,sprint);
  }

  private async attachRow(tx:Transaction,actor:Actor,issue:IssueRow,form:Pick<FormTemplate,'id'|'name'|'description'|'fields'|'lockOnSubmit'>,answers:FormAnswers) {
    const {rows:[row]}=await tx.client.query<ResponseRow>(`INSERT INTO issue_forms
      (issue_id,template_id,name,description,fields,answers,status,lock_on_submit)
      VALUES ($1,$2,$3,$4,$5,$6,'open',$7) RETURNING ${responseColumns}`,
    [issue.id,form.id,form.name,form.description,JSON.stringify(form.fields),JSON.stringify(answers),form.lockOnSubmit]);
    const payload={projectId:issue.projectId,issueId:issue.id,actorId:actor.id,formId:row!.id,templateId:form.id,status:'open' as const};
    tx.publish({type:'forms.attached',payload});
    await recordIssueChanges(tx,issue,actor.id,[{field:'forms',before:null,after:{name:form.name,status:'open'}}]);
    return row!;
  }

  async templateVersion(tx:Transaction,actor:Actor,selector:Selector,id:string) {
    const issue=await this.writable(tx,actor,selector);
    return (await findFormTemplate(tx.client,id,issue.projectId,true)).version;
  }

  async responseVersion(tx:Transaction,actor:Actor,selector:Selector,id:string) {
    const issue=await this.readable(actor,selector,tx.client);
    return (await this.response(tx.client,issue.id,id)).version;
  }

  attach(actor:Actor,selector:Selector,input:IssueFormAttach) {
    return this.db.transaction(tx=>this.attachInTransaction(tx,actor,selector,input));
  }

  async attachInTransaction(tx:Transaction,actor:Actor,selector:Selector,input:IssueFormAttach) {
    const issue=await this.writable(tx,actor,selector);
    const invalidTemplate=()=>formInputError('Choose an available form template for this project and issue type');
    const template=await findFormTemplate(tx.client,input.templateId,issue.projectId,true).catch(error=>{
      if (error instanceof ApiError && error.getStatus()===404) throw invalidTemplate();
      throw error;
    });
    if (!template.enabled || template.typeId!==issue.typeId) throw invalidTemplate();
    if (input.version!==template.version) throw formConflict();
    const answers=await validateFormAnswers(tx.client,template.fields,input.answers??{},false);
    await this.validateAttachmentChoices(tx.client,actor,issue,template.fields,answers);
    await this.apply(tx,actor,issue,template.fields,answers);
    const row=await this.attachRow(tx,actor,issue,template,answers);
    const updated=await this.reader.find(actor,{id:issue.id},tx.client);
    return this.presentResponse(tx.client,actor,updated,row);
  }

  update(actor:Actor,selector:Selector,id:string,input:IssueFormWrite) {
    return this.db.transaction(tx=>this.updateInTransaction(tx,actor,selector,id,input));
  }

  async uploadTarget(actor:Actor,selector:Selector,id:string) {
    const issue=await this.readable(actor,selector,this.db.pool);
    await this.access.requireProject(actor,'issue.edit',issue.projectId,this.db.pool,issue.id,'write');
    const row=await this.response(this.db.pool,issue.id,id);
    if (row.status!=='open') throw formInputError('Reopen the form before editing its answers');
    const fields=row.fields.filter(field=>field.kind==='attachment').map(field=>field.id);
    if (!fields.length) throw formInputError('This form has no attachment field');
    await this.attachments.requireUploads(actor,issue.projectId,this.db.pool,issue.id);
    return {fields,limit:await this.attachments.uploadLimit()};
  }

  updateWithUploads(actor:Actor,selector:Selector,id:string,input:IssueFormWrite,files:readonly FormUpload[]) {
    if (!files.length) throw formInputError('Attach at least one file');
    return this.attachments.withStagedUploads(files,batch=>
      this.db.transaction(tx=>this.updateInTransaction(tx,actor,selector,id,input,batch)));
  }

  async updateInTransaction(tx:Transaction,actor:Actor,selector:Selector,id:string,input:IssueFormWrite,batch?:StagedAttachmentBatch<FormUpload>) {
    const issue=await this.writable(tx,actor,selector);
    const row=await this.response(tx.client,issue.id,id,true);
    if (row.version!==input.version) throw formConflict();
    if (row.status==='locked')
      await this.access.requireProject(actor,'forms.manage',issue.projectId,tx.client,undefined,'write');
    if (row.status!=='open' && (input.answers || batch)) throw formInputError('Reopen the form before editing its answers');
    let status:FormStatus=input.status??row.status;
    if (status==='locked' && row.status!=='locked')
      await this.access.requireProject(actor,'forms.manage',issue.projectId,tx.client,undefined,'write');
    if (row.status==='open' && status==='submitted' && row.lockOnSubmit) status='locked';

    const linked=await this.linked(tx.client,actor,issue,[row]);
    const available=await this.attachmentChoices(tx.client,issue.id,[row]);
    const current=present(row,linked,true,available);
    const proposed={...current.answers,...input.answers};
    const supplied=batch?answersForUploads(current.fields,proposed,batch.ids):proposed;
    const hidden=hiddenReferenceAnswers(row,current.fields,linked);
    const edited=new Set([...Object.keys(input.answers??{}),...Array.from(batch?.ids.keys()??[],file=>file.fieldname)]);
    const validationFields=current.fields.map(field=>hidden.has(field.id) && !edited.has(field.id)?{...field,required:false}:field);
    const answers=await validateFormAnswers(tx.client,validationFields,supplied,row.status==='open' && status!=='open');
    const changes=Object.fromEntries(Object.entries(answers).filter(([field,value])=>edited.has(field) &&
      !isDeepStrictEqual(current.answers[field],value)));
    if (current.fields.some(field=>Object.hasOwn(changes,field.id) && hidden.has(field.id) &&
      (field.mapping || typeof hidden.get(field.id)==='string'))) throw unavailableFormChoice();
    await this.validateAttachmentChoices(tx.client,actor,issue,current.fields,changes,new Set(batch?.ids.values()));
    if (current.fields.some(field=>field.mapping && Object.hasOwn(changes,field.id))) {
      if (input.issueVersion!==linked.issueVersion) throw formConflict();
    }
    await this.apply(tx,actor,issue,current.fields,changes);
    if (status===row.status && !Object.keys(changes).length) return current;
    await batch?.add(tx,actor,issue.id);

    const shown=new Set(current.fields.map(field=>field.id));
    const stored:FormAnswers={...Object.fromEntries(Object.entries(row.answers).filter(([field])=>!shown.has(field))),...answers};
    for (const [field,selection] of hidden) {
      const visible=stored[field];
      const choices=Array.isArray(visible)?visible.filter((id):id is string=>typeof id==='string'):[];
      stored[field]=typeof selection==='string' ? selection : [...new Set([...choices,...selection])];
    }
    const {rows:[updated]}=await tx.client.query<ResponseRow>(`UPDATE issue_forms SET answers=$3,status=$4,version=version+1,
      updated_at=clock_timestamp() WHERE issue_id=$1 AND id=$2 RETURNING ${responseColumns}`,
    [issue.id,id,JSON.stringify(stored),status]);
    const payload={projectId:issue.projectId,issueId:issue.id,actorId:actor.id,formId:id,templateId:row.templateId,status};
    if (row.status==='open' && status!=='open') await publishFormSubmission(tx,{...payload,formVersion:updated!.version});
    else if (row.status!=='open' && status==='open') tx.publish({type:'forms.reopened',payload});
    else tx.publish({type:'forms.updated',payload});
    await recordIssueChanges(tx,issue,actor.id,[{field:'forms',before:{name:row.name,status:row.status},after:{name:row.name,status}}]);
    const latest=await this.reader.find(actor,{id:issue.id},tx.client);
    return this.presentResponse(tx.client,actor,latest,updated!);
  }

  remove(actor:Actor,selector:Selector,id:string,version:number) {
    return this.db.transaction(async tx=>{
      const issue=await this.writable(tx,actor,selector);
      const row=await this.response(tx.client,issue.id,id,true);
      if (row.status==='locked')
        await this.access.requireProject(actor,'forms.manage',issue.projectId,tx.client,undefined,'write');
      if (row.version!==version) throw formConflict();
      await tx.client.query('DELETE FROM issue_forms WHERE issue_id=$1 AND id=$2',[issue.id,id]);
      await recordIssueChanges(tx,issue,actor.id,[{field:'forms',before:{name:row.name,status:row.status},after:null}]);
      tx.publish({type:'forms.removed',payload:{projectId:issue.projectId,issueId:issue.id,actorId:actor.id,
        formId:id,templateId:row.templateId,status:row.status}});
    });
  }

  copy(actor:Actor,selector:Selector,input:IssueFormCopy) {
    return this.db.transaction(tx=>this.copyInTransaction(tx,actor,selector,input));
  }

  async copyInTransaction(tx:Transaction,actor:Actor,selector:Selector,input:IssueFormCopy) {
    const destination=await this.writable(tx,actor,selector);
    const sourceIssue=await this.readable(actor,{key:input.sourceIssueKey},tx.client);
    const source=await this.response(tx.client,sourceIssue.id,input.sourceFormId);
    if (source.version!==input.version) throw formConflict();
    const visible=await this.presentResponse(tx.client,actor,sourceIssue,source,false);
    if (sourceIssue.id!==destination.id)
      for (const field of visible.fields) if (field.kind==='attachment') delete visible.answers[field.id];
    const fields=sourceIssue.projectId===destination.projectId && sourceIssue.typeId===destination.typeId
      ? visible.fields : await this.copyMappings(tx.client,destination,visible.fields,sourceIssue.projectId===destination.projectId);
    const answers=scopedFormAnswers(fields,visible.answers);
    await this.apply(tx,actor,destination,fields,answers);
    const copy=await this.attachRow(tx,actor,destination,{...visible,id:source.templateId,fields},answers);
    const updated=await this.reader.find(actor,{id:destination.id},tx.client);
    return this.presentResponse(tx.client,actor,updated,copy);
  }

  private async copyMappings(client:PoolClient,target:IssueRow,fields:FormField[],sameProject:boolean) {
    const custom=fields.some(field=>typeof field.mapping==='object') ? await applicableFields(client,target.projectId,target.typeId) : [];
    const definitions=new Map(custom.map(field=>[field.id,field]));
    return fields.filter(field=>sameProject || (!referenceKind(field.kind) && field.mapping!=='affectedServices')).map(({mapping,...field})=>{
      if (typeof mapping==='object') {
        const definition=definitions.get(mapping.customFieldId);
        if (!compatibleFormField({...field,mapping},definition?.kind)) return field;
        if (definition?.options.length) {
          const available=new Map(definition.options.filter(option=>!option.disabled).map(option=>[option.id,option]));
          if (field.options.some(option=>!available.has(option.value) || option.parent!==available.get(option.value)?.parentId)) return field;
        }
      }
      if (mapping==='parentId') return field;
      if (['priorityId','components','fixVersions','affectedVersions','assigneeId'].some(key=>mapping===key) && !sameProject) return field;
      return {...field,mapping};
    });
  }

}
