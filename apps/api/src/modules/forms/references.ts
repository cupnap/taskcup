import {Inject,Injectable} from '@nestjs/common';
import {idSchema,visibleFormFields,type Actor,type FormAnswers,type FormField,type FormReferenceKind,type FormReferenceQuery} from '@taskcup/shared';
import {AccessService,ApiError,Database,visibleIssues,type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {BoardConfig,BoardSprints} from '../boards';
import {closedFields} from '../customfields';
import type {IssueConnection} from '../issues';
import {readableFilterSharing} from '../query';
import {formConflict,formInputError} from './fields';

type Reference = Exclude<FormReferenceKind,'multigroup'>|'affectedServices';
type Option = {value:string;label:string};
type References = {choices:ReadonlyMap<Reference,ReadonlyMap<string,Option>>;closed:Pick<ReadonlySet<string>,'has'>};
type Source = {sql:string;values:unknown[]};
const displayOption=({value,label}:Option):Option=>({value,label:label.slice(0,120).replace(/\p{Cs}$/u,'')});

export function referenceKind(kind:FormField['kind']):Reference|undefined {
  if (kind==='multigroup') return 'group';
  if (kind==='group' || kind==='parent' || kind==='sprint') return kind;
}

export function fieldReference(field:FormField) {
  return field.mapping==='affectedServices' ? field.mapping : referenceKind(field.kind);
}

function pickedIds(answer:FormAnswers[string]|undefined) {
  if (typeof answer==='string') return [answer];
  return Array.isArray(answer) ? answer.filter((value):value is string=>typeof value==='string') : [];
}

export const unavailableFormChoice=()=>formInputError('An answer has the wrong type or an unavailable choice');

// A form neither shows nor asks for a field its source closed, nor what depends on the answer to it.
function openFormFields(fields:readonly FormField[],closed:References['closed']) {
  const open=new Set<string>();
  return fields.filter(({id,mapping,condition})=>{
    if ((typeof mapping==='object' && closed.has(mapping.customFieldId)) || (condition && !open.has(condition.fieldId))) return false;
    open.add(id);
    return true;
  });
}

export function scopedFormFields(fields:readonly FormField[],{choices,closed}:References):FormField[] {
  const scoped=new Map<string,FormField>();
  for (const field of openFormFields(fields,closed)) {
    if (field.condition) {
      const source=scoped.get(field.condition.fieldId);
      if (!source || (fieldReference(source) &&
        field.condition.values.some(value=>!source.options.some(option=>option.value===value)))) continue;
    }
    const kind=fieldReference(field);
    if (!kind) {
      scoped.set(field.id,field);
      continue;
    }
    const visible=choices.get(kind);
    const options=field.options.flatMap(({value})=>{
      const option=visible?.get(value);
      return option?[option]:[];
    });
    if (options.length) scoped.set(field.id,{...field,options});
  }
  return [...scoped.values()];
}

export function hiddenFormChoices(field:FormField,visible?:FormField) {
  const seen=new Set(visible?.options.map(option=>option.value));
  return fieldReference(field) ? field.options.filter(option=>!seen.has(option.value)) : [];
}

export function scopedFormAnswers(fields:readonly FormField[],answers:FormAnswers) {
  return Object.fromEntries(visibleFormFields(fields,answers).flatMap(field=>{
    const {id,kind,options}=field;
    const value=answers[id];
    if (value===undefined) return [];
    if (!fieldReference(field) || value===null) return [[id,value]];
    const visible=new Set(options.map(option=>option.value));
    const valid=pickedIds(value).filter(id=>visible.has(id));
    if (kind==='multigroup' || field.mapping==='affectedServices') return [[id,valid]];
    return valid[0] ? [[id,valid[0]]] : [];
  })) as FormAnswers;
}

@Injectable()
export class FormReferences {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(BoardConfig) private readonly boards:BoardConfig,@Inject(BoardSprints) private readonly sprints:BoardSprints) {}

  private async source(client:IssueConnection,actor:Actor,projectId:string,kind:Reference,typeId?:string,choose=false):Promise<Source> {
    const empty={sql:'SELECT NULL::uuid AS value,NULL::text AS label WHERE false',values:[]};
    if (kind==='group') {
      const allowed=await this.access.can(actor,'permissions.manage',{projectId},client,'read') ||
        await this.access.can(actor,'permissions.admin',{},client,'read');
      return allowed ? {sql:'SELECT id AS value,name AS label FROM permission_groups',values:[]} : empty;
    }
    if (kind==='affectedServices') {
      if (!await this.access.can(actor,'components.view',{projectId},client,'read')) return empty;
      return {sql:`SELECT id AS value,name AS label FROM project_components WHERE project_id=$1
        ${choose?'AND NOT archived':''}`,values:[projectId]};
    }
    if (kind==='parent') {
      const visible=visibleIssues(this.access,actor);
      const values=[...visible.values];
      const hierarchy=typeId ? `WHERE catalogue.hierarchy_level=(SELECT child.hierarchy_level+1
        FROM issue_types type JOIN issue_type_catalogue child ON child.id=type.catalogue_id
        WHERE type.project_id=$${values.push(projectId)} AND type.id=$${values.push(typeId)} AND type.available)` : '';
      return {values,sql:`SELECT i.id AS value,p.key||'-'||i.number||' · '||i.title AS label
        FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
        ${typeId?'JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue catalogue ON catalogue.id=t.catalogue_id':''}
        ${hierarchy}`};
    }
    if (!await this.access.can(actor,'board.view',{projectId},client,'read')) return empty;
    const sharing=readableFilterSharing(this.access,actor,'f');
    const values=[...sharing.values,projectId];
    return {values,sql:`SELECT s.id AS value,s.name AS label
      FROM board_sprints s JOIN boards b ON b.id=s.board_id
      WHERE s.project_id=$${values.length} AND s.deleted_at IS NULL AND b.kind='scrum'
        ${choose?"AND s.status<>'completed'":''}
        AND (b.filter_id IS NULL OR EXISTS (SELECT FROM query_saved_filters f WHERE f.id=b.filter_id AND ${sharing.predicate}))`};
  }

  async options(actor:Actor,projectId:string,{kind,typeId,q,...page}:FormReferenceQuery) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'forms.manage',projectId,client,undefined,'read');
      const type=await client.query('SELECT FROM issue_types WHERE id=$1 AND project_id=$2 AND available AND NOT subtask',[typeId,projectId]);
      if (!type.rowCount) throw formInputError('Choose an available issue type from this project');
      const source=await this.source(client,actor,projectId,referenceKind(kind)!,typeId,true);
      const result=await queryPage<Option>(this.db,{sql:`SELECT value,label FROM (${source.sql}) available
        WHERE strpos(lower(label),lower($${source.values.length+1}))>0`,values:[...source.values,q],
      cursorContext:JSON.stringify(['form-references',actor.id,projectId,typeId,kind,q])},page,
      {keys:[{column:'label'}],id:{column:'value'}},client);
      return {...result,items:result.items.map(displayOption)};
    });
  }

  private async closed(client:IssueConnection,projectId:string,fields:readonly FormField[]):Promise<References['closed']> {
    return fields.some(({mapping})=>typeof mapping==='object') ? closedFields(client,projectId) : new Set<string>();
  }

  async available(client:IssueConnection,actor:Actor,projectId:string,fields:readonly FormField[],typeId?:string,
    choose=false):Promise<References> {
    const requested=new Map<Reference,Set<string>>();
    for (const field of fields) {
      const kind=fieldReference(field);
      if (!kind) continue;
      const ids=requested.get(kind)??new Set();
      for (const option of field.options) if (idSchema.safeParse(option.value).success) ids.add(option.value);
      requested.set(kind,ids);
    }
    const result=new Map<Reference,Map<string,Option>>();
    for (const [kind,ids] of requested) {
      if (!ids.size) continue;
      const source=await this.source(client,actor,projectId,kind,typeId,choose);
      const {rows}=await client.query<Option>(`SELECT value,label FROM (${source.sql}) available
        WHERE value=ANY($${source.values.length+1}::uuid[])`,[...source.values,[...ids]]);
      result.set(kind,new Map(rows.map(row=>[row.value,displayOption(row)])));
    }
    return {choices:result,closed:await this.closed(client,projectId,fields)};
  }

  async validateTemplate(client:IssueConnection,actor:Actor,projectId:string,typeId:string,fields:FormField[],authenticated:boolean) {
    const references=fields.filter(field=>fieldReference(field));
    if (!references.length) return;
    if (!authenticated && references.some(field=>referenceKind(field.kind)))
      throw formInputError('Use directory, parent and sprint choices only on forms requiring sign-in');
    const {choices}=await this.available(client,actor,projectId,references,typeId,true);
    if (references.some(field=>field.options.some(option=>!choices.get(fieldReference(field)!)?.has(option.value))))
      throw formInputError('A form reference is unavailable in this project');
  }

  // Anybody may answer a form without an actor, and its choices are open to everybody.
  async templateFields(client:IssueConnection,actor:Actor|null,projectId:string,fields:FormField[],typeId?:string,choose=false) {
    if (!actor) return openFormFields(fields,await this.closed(client,projectId,fields));
    return scopedFormFields(fields,await this.available(client,actor,projectId,fields,typeId,choose));
  }

  async validateAnswers(client:IssueConnection,actor:Actor,projectId:string,typeId:string,fields:FormField[],answers:FormAnswers) {
    const selected=fields.flatMap(field=>{
      if (!fieldReference(field)) return [];
      const ids=new Set(pickedIds(answers[field.id]));
      return ids.size ? [{...field,options:field.options.filter(option=>ids.has(option.value))}] : [];
    });
    if (!selected.length) return;
    const {choices}=await this.available(client,actor,projectId,selected,typeId,true);
    if (selected.some(field=>pickedIds(answers[field.id]).some(id=>!choices.get(fieldReference(field)!)?.has(id))))
      throw unavailableFormChoice();
  }

  async lockCounters(client:IssueConnection,projectId:string,parentId:string|null) {
    try {
      await client.query(`SELECT project_id FROM issue_counters WHERE project_id IN ($1,(SELECT project_id FROM issues WHERE id=$2))
        ORDER BY project_id FOR UPDATE NOWAIT`,[projectId,parentId]);
    } catch (error) {
      if (typeof error==='object' && error!==null && 'code' in error && error.code==='55P03') throw formConflict();
      throw error;
    }
  }

  async assignSprint(tx:Transaction,actor:Actor,issue:{id:string;projectId:string;type:{subtask:boolean}},sprint:string|null) {
    if (issue.type.subtask) throw formInputError('The parent work item determines this sprint');
    const {client}=tx;
    await this.access.requireProject(actor,'board.rank',issue.projectId,client,undefined,'write');
    const {rows:[current]}=await client.query<{id:string|null}>('SELECT board_sprint_id AS id FROM issues WHERE id=$1',[issue.id]);
    if (sprint===current?.id) return;
    let locked:{id:string;board_id:string|null;status:string}[];
    try {
      ({rows:locked}=await client.query(`SELECT id,board_id,status FROM board_sprints
        WHERE project_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY id FOR NO KEY UPDATE NOWAIT`,
      [issue.projectId,[current?.id,sprint].filter(Boolean)]));
    } catch (error) {
      if (typeof error==='object' && error!==null && 'code' in error && error.code==='55P03') throw formConflict();
      throw error;
    }
    const target=locked.find(item=>item.id===(sprint??current?.id));
    if (!target?.board_id || (sprint && target.status==='completed')) throw unavailableFormChoice();
    const board=await this.boards.readable(actor,target.board_id,client).catch(error=>{
      if (error instanceof ApiError && error.getStatus()===404) throw unavailableFormChoice();
      throw error;
    });
    if (board.kind!=='scrum' || board.projectId!==issue.projectId) throw unavailableFormChoice();
    if (sprint && board.filterId) {
      const matched=await this.boards.matchedRows(actor,board,client,[issue.id]);
      const values:unknown[]=[];
      const sql=matched(value=>'$'+values.push(value));
      if (!(await client.query(`SELECT FROM (${sql}) matching`,values)).rowCount) throw unavailableFormChoice();
    }
    if ((await this.sprints.assign(tx,board,actor,[issue.id],sprint)).size)
      tx.publish({type:'issue.updated',payload:{issueId:issue.id,projectId:issue.projectId,actorId:actor.id,fields:['sprint']}});
  }
}
