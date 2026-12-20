import {canonicalJson} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldKind,SourceStatus,SourceType,SourceVersion} from '../project-environment';
import type {SourceProject,SourceValue} from '../project-source';
import {read,redmineDate,redmineId,redmineName,redmineNamed,redmineProjectId,type RedmineTransport} from './redmine-http';
import {redmineStandardFields} from './redmine-fields';
import {sourceEnum} from './source-http';

const subtaskSuffix=':subtask';
const projectShape=z.object({project:z.object({id:redmineId,trackers:z.array(redmineNamed).optional(),
  issue_categories:z.array(redmineNamed).optional(),issue_custom_fields:z.array(redmineNamed).optional()})});
const trackers=z.object({trackers:z.array(redmineNamed.extend({default_status:redmineNamed.optional()}))});
const statuses=z.object({issue_statuses:z.array(redmineNamed.extend({is_closed:z.boolean()}))});
const versions=z.object({versions:z.array(redmineNamed.extend({description:z.string().nullable().optional(),
  status:sourceEnum(['open','locked','closed'],'open'),due_date:redmineDate.nullable().optional()}))});
const customFields=z.object({custom_fields:z.array(z.object({id:redmineId,name:redmineName,customized_type:z.string().optional(),
  field_format:z.string(),multiple:z.boolean().optional(),visible:z.boolean().optional(),
  possible_values:z.array(z.object({value:z.string(),label:z.string().optional()})).optional()}))});

const formats:Record<string,SourceFieldKind>={string:'text',text:'paragraph',int:'number',float:'number',date:'date',
  link:'url',user:'people',version:'versions',progressbar:'number'};

// Redmine nests subtasks to any depth, while a destination work type belongs to one level.
// A tracker therefore appears once for top-level issues and once for subtasks.
export function issueType(tracker:SourceValue,subtask:boolean):SourceValue {
  return subtask?{id:tracker.id+subtaskSuffix,name:'↳ '+tracker.name}:tracker;
}

async function classification(transport:RedmineTransport,catalogue:z.output<typeof projectShape>['project']) {
  const types:SourceType[]=(catalogue.trackers??[]).flatMap(tracker=>[
    {...tracker,level:'standard' as const},{...issueType(tracker,true),level:'subtask' as const}]);
  const defaults=new Set(read(trackers,await transport.json('/trackers.json')).trackers.flatMap(t=>t.default_status?[t.default_status.id]:[]));
  const found=read(statuses,await transport.json('/issue_statuses.json')).issue_statuses;
  const result:SourceStatus[]=found.map(({id,name,is_closed})=>({id,name,category:is_closed?'done':defaults.has(id)?'todo':'in-progress'}));
  return {types,statuses:result};
}

// The complete definitions require administrator rights. Other keys still receive the project's field names, and whether
// everyone sees a field is then unknown: a running transfer nobody confirmed does not read such fields.
const fieldDefinitions=(transport:RedmineTransport)=>transport.optional('/custom_fields.json');

async function fields(transport:RedmineTransport,project:SourceProject,catalogue:z.output<typeof projectShape>['project']):Promise<SourceField[]> {
  const enabled=new Map((catalogue.issue_custom_fields??[]).map(f=>[f.id,f.name]));
  const raw=await fieldDefinitions(transport);
  const definitions=raw===undefined?undefined:read(customFields,raw).custom_fields.filter(f=>f.customized_type===undefined || f.customized_type==='issue');
  const custom:SourceField[]=definitions
    ? definitions.filter(f=>!enabled.size || enabled.has(f.id)).map(f=>{
      const options=f.possible_values?.map(v=>({id:v.value,name:v.label??v.value}));
      const kind=f.field_format==='list' || f.field_format==='enumeration'?(f.multiple?'multiple':'single'):formats[f.field_format]??'unknown';
      return {id:f.id,name:f.name,kind,global:true,multiple:Boolean(f.multiple),...options?.length&&{options},...f.visible===false&&{readable:false}};
    })
    : [...enabled].map(([id,name])=>({id,name,kind:'unknown' as const,global:true,
      ...project.confirmedUnrestricted===false&&{readable:false,unverified:true as const}}));
  return [...redmineStandardFields,...custom];
}

async function releases(transport:RedmineTransport,project:SourceProject,catalogue:z.output<typeof projectShape>['project']) {
  const data=read(versions,await transport.json('/projects/'+redmineProjectId(project)+'/versions.json'));
  const list:SourceVersion[]=data.versions.map(v=>({id:v.id,name:v.name,released:v.status==='closed',archived:v.status==='locked',
    releaseDate:v.due_date??null,...v.description&&{description:v.description}}));
  return {versions:list,components:(catalogue.issue_categories??[]).map(({id,name})=>({id,name}))};
}

async function projectCatalogue(transport:RedmineTransport,project:SourceProject) {
  const data=read(projectShape,await transport.json('/projects/'+redmineProjectId(project)+'.json?include=trackers,issue_categories,issue_custom_fields'));
  return data.project;
}

export async function redmineEnvironment(transport:RedmineTransport,project:SourceProject):Promise<SourceEnvironment> {
  const catalogue=await projectCatalogue(transport,project);
  return {...await classification(transport,catalogue),fields:await fields(transport,project,catalogue),...await releases(transport,project,catalogue)};
}

// Only the definitions tell that a field is visible to some roles and not to everyone in the project.
export async function redmineFieldsUnmarked(transport:RedmineTransport,project:SourceProject) {
  const catalogue=await projectCatalogue(transport,project);
  return Boolean(catalogue.issue_custom_fields?.length) && await fieldDefinitions(transport)===undefined;
}

export async function refreshRedmineClassification(transport:RedmineTransport,project:SourceProject,current:SourceEnvironment) {
  // A field closed for some roles changes no issue, so its definition is read without waiting for one.
  const catalogue=await projectCatalogue(transport,project);
  const next={...await classification(transport,catalogue),fields:await fields(transport,project,catalogue)};
  if (canonicalJson(next)===canonicalJson({types:current.types,statuses:current.statuses,fields:current.fields})) return;
  return {...current,...next};
}
