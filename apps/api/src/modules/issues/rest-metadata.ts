import {Inject,Injectable} from '@nestjs/common';
import {idSchema,screenEditFields,type Actor,type EntityPropertyValue,type IssueType,type ScreenField} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,Database} from '../../core';
import {restId} from '../../core/rest-ids';
import {queryPage} from '../../core/pagination';
import {restFieldName,type selectionFields} from './rest-fields';
import {IssueLinks} from './links';
import {IssueReader,type IssueConnection} from './reader';
import {fieldsOnScreen} from './screen-validation';
import {projectScreenFieldOptions,resolveIssueScreens,screenIssueType} from '../screens';
import {readEditorRenderer} from '../editor';

export const restMetaType = z.object({id:idSchema,name:z.string(),subtask:z.boolean(),description:z.string().optional()}).strict();
const choice = z.object({id:idSchema,name:z.string()}).strict();
export const restMetaField = z.object({
  fieldId:z.string(),key:z.string(),name:z.string(),required:z.boolean(),operations:z.array(z.enum(['set','add','remove','edit'])),
  schema:z.object({type:z.string(),system:z.string().optional(),custom:z.string().optional()}).strict(),
  allowedValues:choice.array().optional(),defaultValue:choice.optional(),hasDefaultValue:z.boolean(),
}).strict();
export const restProjectCreateMeta = z.object({
  id:restId,key:z.string(),name:z.string(),issuetypes:restMetaType.array(),
}).strict();

const coreMetadata = new Map<ScreenField,{name:string;type:string}>([
  ['title',{name:'Summary',type:'string'}],['description',{name:'Description',type:'doc'}],
  ['typeId',{name:'Issue type',type:'issuetype'}],['priorityId',{name:'Priority',type:'priority'}],
  ['assigneeId',{name:'Assignee',type:'user'}],['labels',{name:'Labels',type:'array'}],
  ['parentId',{name:'Parent',type:'issuelink'}],['dueDate',{name:'Due date',type:'date'}],
  ['securityLevelId',{name:'Security level',type:'securitylevel'}],
  ['components',{name:'Components',type:'array'}],['fixVersions',{name:'Fix versions',type:'array'}],
  ['affectedVersions',{name:'Affected versions',type:'array'}],['environment',{name:'Environment',type:'string'}],
  ['storyPoints',{name:'Story points',type:'number'}],['startDate',{name:'Start date',type:'date'}],
  ['epicName',{name:'Epic name',type:'string'}],['epicColor',{name:'Epic color',type:'string'}],
  ['epicStatus',{name:'Epic status',type:'string'}],
]);

export const restIssueType = ({id,name,subtask,description}:IssueType) => ({id,name,subtask,description});
type IssueView = ReturnType<typeof selectionFields>;
type Expansions = {expand?: ('schema'|'names')[]; properties?: string[]; fields?:string[]};

const responseMetadata = new Map([
  ...[...coreMetadata].map(([key,definition])=>[restFieldName(key),definition] as const),
  ['project',{name:'Project',type:'project'}],['status',{name:'Status',type:'status'}],
  ['reporter',{name:'Reporter',type:'user'}],['created',{name:'Created',type:'datetime'}],
  ['updated',{name:'Updated',type:'datetime'}],['resolutiondate',{name:'Resolved',type:'datetime'}],
  ['resolution',{name:'Resolution',type:'resolution'}],['issuelinks',{name:'Linked issues',type:'array'}],
  ['comment',{name:'Comment',type:'array'}],
]);

@Injectable()
export class RestIssueMetadata {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueLinks) private readonly links:IssueLinks,
    @Inject(IssueReader) private readonly reader:IssueReader,
  ) {}

  async types(projectId:string) {
    return (await this.reader.options(projectId)).types.map(restIssueType);
  }

  async enrich(issues:IssueView[],{expand,properties,fields}:Expansions,client:IssueConnection=this.db.pool,actor?:Actor) {
    if (!issues.length) return issues;
    const linked = actor && fields && !fields.includes('-issuelinks') &&
      fields.some(field=>field==='issuelinks' || field==='*all');
    if (linked) {
      const byOwner = await this.links.restLinks(client,actor,issues.map(({id})=>id));
      issues = issues.map(issue=>({...issue,fields:{...issue.fields,issuelinks:byOwner.get(issue.id) ?? []}}));
    }
    if (!expand?.length && !properties?.length) return issues;
    const byIssue = new Map<string,[string,EntityPropertyValue][]>();
    if (properties?.length) {
      const {rows} = await client.query<{issue_id:string;key:string;value:EntityPropertyValue}>(
        'SELECT issue_id,key,value FROM issue_properties WHERE issue_id=ANY($1::uuid[]) AND key=ANY($2::text[])',
        [issues.map(issue=>issue.id),properties],
      );
      for (const {issue_id,key,value} of rows) {
        const entries = byIssue.get(issue_id) ?? [];
        entries.push([key,value]);
        byIssue.set(issue_id,entries);
      }
    }
    const names = new Map<string,string>();
    if (expand?.includes('names')) {
      const custom = [...new Set(issues.flatMap(issue=>Object.keys(issue.fields)
        .filter(key=>key.startsWith('customfield_')).map(key=>key.slice(12))))];
      if (custom.length) {
        const {rows} = await client.query<{id:string;name:string}>(
          'SELECT id,name FROM customfield_definitions WHERE id=ANY($1::uuid[])',[custom],
        );
        for (const field of rows) names.set('customfield_'+field.id,field.name);
      }
    }
    return issues.map(issue=>{
      const keys = Object.keys(issue.fields);
      return {...issue,
        ...(properties?.length && {properties:Object.fromEntries(byIssue.get(issue.id) ?? [])}),
        ...(expand?.includes('names') && {names:Object.fromEntries(keys.map(key=>[key,names.get(key) ?? responseMetadata.get(key)?.name ?? key]))}),
        ...(expand?.includes('schema') && {schema:Object.fromEntries(keys.map(key=>{
          const metadata = responseMetadata.get(key);
          return [key,metadata ? {type:metadata.type,system:key} : {type:'any',custom:key}];
        }))}),
      };
    });
  }

  projects(actor:Actor, filter:{projectKeys?:string[];projectIds?:string[];issuetypeIds?:string[];issuetypeNames?:string[]},
    page:{limit:number;cursor?:string}) {
    const visible = this.access.accessibleProjects(actor,'issue.create');
    return queryPage<z.output<typeof restProjectCreateMeta>>(this.db,{
      sql:`SELECT p.id,p.name,p.key,coalesce(jsonb_agg(jsonb_build_object(
          'id',t.id,'name',t.name,'subtask',t.subtask,'description',t.description
        ) ORDER BY t.position,t.id) FILTER (WHERE t.id IS NOT NULL),'[]') AS issuetypes
        FROM (${visible.sql}) visible JOIN projects p ON p.id=visible.id
        LEFT JOIN issue_types t ON t.project_id=p.id AND t.available
          AND ($6::uuid[] IS NULL AND $7::text[] IS NULL OR t.id=ANY($6) OR t.catalogue_id=ANY($6) OR t.name=ANY($7))
        WHERE ($4::text[] IS NULL AND $5::uuid[] IS NULL OR p.key=ANY($4) OR p.id=ANY($5))
        GROUP BY p.id`,
      values:[...visible.values,filter.projectKeys ?? null,filter.projectIds ?? null,filter.issuetypeIds ?? null,filter.issuetypeNames ?? null],
    },page,{keys:[{column:'key'}],id:{column:'id'}});
  }

  async fields(actor:Actor,projectId:string,typeId:string,operation:'create'|'edit',issueId?:string) {
    const client = this.db.pool;
    const scope = {projectId,issueId};
    if (operation === 'edit' && !await this.access.can(actor,'issue.edit',scope,client,'write')) return [];
    const type = operation === 'create' ? await screenIssueType(client,projectId,typeId) : {id:typeId,subtask:false};
    const [screens,options,canAssign,canSecure,renderer] = await Promise.all([
      resolveIssueScreens(client,projectId,type.id),
      this.reader.options(projectId),
      this.access.can(actor,'issue.assign',scope,client,'write'),
      this.access.can(actor,'permissions.security',scope,client,'write'),
      readEditorRenderer(client,projectId,'description'),
    ]);
    const screen = screens[operation];
    const issueType = options.types.find(item=>item.id===type.id);
    if (!issueType && operation==='edit') return [];
    const fieldOptions = new Map((await projectScreenFieldOptions(client,projectId,type.id)).map(field=>[field.id,field.name]));
    const structural:ScreenField[] = operation==='create' ? ['title','typeId',...(type.subtask ? ['parentId'] as const : [])] : [];
    const candidates = new Set<ScreenField>(screen
      ? [...structural,...fieldsOnScreen(screen)]
      : [...screenEditFields,...fieldOptions.keys()].filter(key=>idSchema.safeParse(key).success || coreMetadata.has(key)));
    if (!canAssign) candidates.delete('assigneeId');
    if (!canSecure || issueType?.subtask || (operation==='edit' && !screen)) candidates.delete('securityLevelId');
    if (issueType?.epic) candidates.delete('parentId');
    else for (const key of ['epicName','epicColor','epicStatus'] as const) candidates.delete(key);
    const choices = new Map<ScreenField,{id:string;name:string;isDefault:boolean}[]>([
      ['priorityId',options.priorities],['typeId',options.types],
    ]);
    const required = new Set(screen?.required);
    return [...candidates].flatMap(key=>{
      const core = coreMetadata.get(key);
      const name = core?.name ?? fieldOptions.get(key);
      if (!name || (!core && !idSchema.safeParse(key).success)) return [];
      const fieldId = restFieldName(key);
      const allowed = choices.get(key);
      const defaultEntry = operation === 'create' && allowed?.find(value=>value.isDefault);
      const type = key==='description' && renderer==='plain' ? 'string' : core?.type ?? 'any';
      return [{
        fieldId,key:fieldId,name,required:key==='title' || structural.includes(key) || required.has(key),operations:operation==='edit' && ['labels','components','fixVersions','affectedVersions'].includes(key)
          ? ['set','add','remove','edit'] as const : ['set'] as const,
        schema:{type,...(core ? {system:fieldId} : {custom:fieldId})},
        hasDefaultValue:Boolean(defaultEntry),
        ...(allowed && {allowedValues:allowed.map(({id,name})=>({id,name}))}),
        ...(defaultEntry && {defaultValue:{id:defaultEntry.id,name:defaultEntry.name}}),
      }];
    });
  }
}
