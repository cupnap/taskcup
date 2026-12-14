import {Inject,Injectable} from '@nestjs/common';
import {isDeepStrictEqual} from 'node:util';
import {formTemplateSchema,formTemplateSummarySchema,type Actor,type FormField,type FormTemplate,type FormTemplateInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,Database,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName,queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {applicableFields} from '../customfields';
import {compatibleFormField,formConflict,formInputError,formMissing,uuidChoices,validateFormPatterns} from './fields';
import {FormReferences,hiddenFormChoices,referenceKind,scopedFormFields} from './references';

type Connection = Pick<PoolClient,'query'>;
export const formTemplateColumns = `id,project_id AS "projectId",type_id AS "typeId",name,description,fields,access,
  reporter_id AS "reporterId",enabled,lock_on_submit AS "lockOnSubmit",collector,version`;

export async function findFormTemplate(client:Connection,id:string,projectId?:string,lock=false) {
  const {rows:[row]}=await client.query<FormTemplate>(
    `SELECT ${formTemplateColumns} FROM form_templates WHERE id=$1 AND deleted_at IS NULL
      AND ($2::uuid IS NULL OR project_id=$2)${lock?' FOR SHARE':''}`,[id,projectId??null]);
  if (!row) throw formMissing();
  return row;
}

export async function formReporter(client:Connection,id:string,lock=false) {
  return (await client.query<Actor>(`SELECT u.id,u.sysadmin,'' AS "sessionId" FROM users u
    WHERE u.id=$1 AND NOT u.service_account AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=u.id) AND ${admittedAccount('u')}${lock?' FOR SHARE OF u':''}`,[id])).rows[0]??null;
}

function mergeTemplateFields(current:FormTemplate,visible:FormField[],input:FormTemplateInput) {
  const viewed=new Map(visible.map(field=>[field.id,field]));
  const fields=[...input.fields];
  const edits=new Map(fields.map((field,index)=>[field.id,index]));
  const retained:{field:FormField;index:number}[]=[];
  const incompatible=()=>formInputError('The form fields cannot be saved together');
  let protectedFields=false;
  for (const [index,field] of current.fields.entries()) {
    const shown=viewed.get(field.id);
    const position=edits.get(field.id);
    const hidden=hiddenFormChoices(field,shown);
    if (shown && !hidden.length) continue;
    protectedFields=true;
    if (!shown) {
      if (position!==undefined) throw incompatible();
      retained.push({field,index});
    } else if (position===undefined) {
      retained.push({field:{...field,options:hidden},index});
    } else {
      const edit=fields[position]!;
      if (edit.kind!==field.kind || !isDeepStrictEqual(edit.mapping,field.mapping)) throw incompatible();
      const hiddenValues=new Set(hidden.map(option=>option.value));
      const options=[...edit.options];
      for (const [optionIndex,option] of field.options.entries())
        if (hiddenValues.has(option.value)) options.splice(optionIndex,0,option);
      fields[position]={...edit,options};
    }
  }
  if (!protectedFields) return fields;
  if (input.typeId!==current.typeId || (input.access==='public' && current.access!=='public')) throw incompatible();
  for (const {field,index} of retained) fields.splice(index,0,field);
  if (input.access==='public' && fields.some(field=>referenceKind(field.kind))) throw incompatible();
  if (!formTemplateSchema.safeParse({...input,fields}).success) throw incompatible();
  return fields;
}

@Injectable()
export class FormTemplates {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(FormReferences) private readonly references:FormReferences) {}

  async list(actor:Actor,projectId:string,page:{limit:number;cursor?:string;available?:string}) {
    const result=await queryPage<FormTemplate>(this.db,{sql:`SELECT ${formTemplateColumns} FROM form_templates WHERE project_id=$1
      AND deleted_at IS NULL AND ($2::boolean IS NULL OR enabled=$2)`,values:[projectId,page.available??null],cursorContext:'form-templates:'+projectId+':'+(page.available??'all')},page,byName);
    const visible=await this.references.available(this.db.pool,actor,projectId,result.items.flatMap(form=>form.fields));
    return {...result,items:result.items.map(form=>({...form,fields:scopedFormFields(form.fields,visible)}))};
  }

  async browse(actor:Actor,projectId:string,page:{limit:number;cursor?:string;available?:string}) {
    if (await this.access.can(actor,'forms.manage',{projectId},this.db.pool,'read')) return this.list(actor,projectId,page);
    const result=await queryPage(this.db,{sql:`SELECT id,name,description,type_id AS "typeId",version,enabled FROM form_templates
      WHERE project_id=$1 AND enabled AND deleted_at IS NULL AND ($2::boolean IS NULL OR enabled=$2)`,
      values:[projectId,page.available??null],cursorContext:'form-templates:'+projectId+':read:'+(page.available??'all')},page,byName);
    return {...result,items:result.items.map(row=>formTemplateSummarySchema.parse(row))};
  }

  async detail(actor:Actor,projectId:string,id:string) {
    const template=await findFormTemplate(this.db.pool,id,projectId);
    return {...template,fields:await this.references.templateFields(this.db.pool,actor,projectId,template.fields)};
  }

  private async mutate<T>(actor:Actor,projectId:string,fn:(tx:Transaction)=>Promise<T>) {
    return this.db.transaction(async tx=>{
      await lockIssueConfiguration(tx.client);
      await lockProjectIssueConfiguration(tx.client,projectId);
      await this.access.lockPermissionChanges(tx.client,'shared');
      await this.access.requireProject(actor,'forms.manage',projectId,tx.client,undefined,'write');
      await requireLiveMutationToken(tx.client,actor,projectId);
      return fn(tx);
    });
  }

  private async validate(client:PoolClient,actor:Actor,projectId:string,input:FormTemplateInput) {
    const classes=await client.query('SELECT FROM issue_types WHERE id=$1 AND project_id=$2 AND available AND NOT subtask',
      [input.typeId,projectId]);
    if (!classes.rowCount) throw formInputError('Choose an available issue type from this project');
    await validateFormPatterns(client,input.fields);
    await this.references.validateTemplate(client,actor,projectId,input.typeId,input.fields,input.access!=='public');
    for (const field of input.fields) {
      if (['user','multiuser'].includes(field.kind)) {
        if (input.access!=='limited' || !uuidChoices(field))
          throw formInputError('Use available users only on project-restricted forms');
        const people=await client.query(`SELECT FROM users u WHERE u.id=ANY($1::uuid[]) AND NOT u.service_account
          AND ${admittedAccount('u')}`,[field.options.map(option=>option.value)]);
        if (people.rowCount!==field.options.length) throw formInputError('A user choice is unavailable');
      }
    }
    if (input.reporterId) {
      const reporter=await formReporter(client,input.reporterId,true);
      if (!reporter || !await this.access.can(reporter,'issue.create',{projectId},client,'write'))
        throw formInputError('The default reporter must be able to create an issue in this project');
    }
    const mapped=input.fields.filter(field=>field.mapping);
    const custom=mapped.some(field=>typeof field.mapping==='object') ? await applicableFields(client,projectId,input.typeId) : [];
    const customById=new Map(custom.map(field=>[field.id,field]));
    for (const field of mapped) {
      const target=typeof field.mapping==='object' ? customById.get(field.mapping.customFieldId) : undefined;
      if (!compatibleFormField(field,target?.kind)) throw formInputError('The mapped issue field is unavailable or has an incompatible type');
      const choices=field.mapping==='priorityId'?'project_issue_priorities':
        field.mapping==='components'?'project_components':
          field.mapping==='fixVersions' || field.mapping==='affectedVersions' || target?.kind==='version' || target?.kind==='versions'
            ?'release_versions':undefined;
      if (choices) {
        if (!uuidChoices(field)) throw formInputError('Use IDs from the mapped issue field for choices');
        const options=await client.query(`SELECT FROM ${choices} WHERE project_id=$1 AND id=ANY($2::uuid[])
          ${choices==='project_issue_priorities'?'':'AND NOT archived'}`,
          [projectId,field.options.map(option=>option.value)]);
        if (options.rowCount!==field.options.length) throw formInputError('A choice is unavailable in the mapped issue field');
      }
      if (target?.options.length) {
        const options=new Map(target.options.filter(option=>!option.disabled).map(option=>[option.id,option]));
        if (field.options.some(option=>!options.has(option.value) || option.parent!==options.get(option.value)?.parentId))
          throw formInputError('Choose available options for the linked issue field');
      }
    }
  }

  async save(actor:Actor,projectId:string,input:FormTemplateInput,previous?:{id:string;version:number}) {
    return this.mutate(actor,projectId,async tx=>{
      const {client}=tx;
      const current=previous && await findFormTemplate(client,previous.id,projectId);
      if (previous && current?.version!==previous.version) throw formConflict();
      await this.validate(client,actor,projectId,input);
      const fields=current ? mergeTemplateFields(current,
        await this.references.templateFields(client,actor,projectId,current.fields),input) : input.fields;
      const values=[projectId,input.typeId,input.name,input.description,JSON.stringify(fields),
        input.access,input.reporterId,input.enabled,input.lockOnSubmit,input.collector&&JSON.stringify(input.collector)];
      const {rows:[row]}=previous ? await client.query<FormTemplate>(`UPDATE form_templates SET
        type_id=$2,name=$3,description=$4,fields=$5,access=$6,reporter_id=$7,enabled=$8,lock_on_submit=$9,collector=$10,
        version=version+1 WHERE project_id=$1 AND id=$11 AND version=$12 AND deleted_at IS NULL RETURNING ${formTemplateColumns}`,
      [...values,previous.id,previous.version]) : await client.query<FormTemplate>(`INSERT INTO form_templates
        (project_id,type_id,name,description,fields,access,reporter_id,enabled,lock_on_submit,collector)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${formTemplateColumns}`,values);
      if (!row) throw formConflict();
      tx.publish({type:'forms.template.changed',payload:{projectId,actorId:actor.id,templateId:row.id,operation:previous?'updated':'created'}});
      return {...row,fields:await this.references.templateFields(client,actor,projectId,row.fields)};
    });
  }

  async remove(actor:Actor,projectId:string,id:string,version:number) {
    return this.mutate(actor,projectId,async tx=>{
      await findFormTemplate(tx.client,id,projectId);
      const {rowCount}=await tx.client.query(`UPDATE form_templates SET deleted_at=clock_timestamp(),enabled=false,version=version+1
        WHERE project_id=$1 AND id=$2 AND version=$3 AND deleted_at IS NULL`,[projectId,id,version]);
      if (!rowCount) throw formConflict();
      tx.publish({type:'forms.template.changed',payload:{projectId,actorId:actor.id,templateId:id,operation:'deleted'}});
      return {id};
    });
  }
}
