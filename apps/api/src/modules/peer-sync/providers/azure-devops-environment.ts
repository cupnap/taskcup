import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceFieldKind,SourceSprint,SourceStatus,SourceType} from '../project-environment';
import type {SourceProject} from '../project-source';
import {azureVersions,type AzureDevOpsClient} from './azure-devops-http';
import {count,identifier,read,timestamp} from './source-http';
import {typeVariants,type SourceLevel} from './source-hierarchy';
import {dayEnd} from './source-sprints';

const list=<T extends z.ZodType>(item:T)=>z.object({count,value:z.array(item)});
const reference=z.object({referenceName:identifier,name:identifier});
const workItemType=z.object({name:identifier,referenceName:identifier,isDisabled:z.boolean().optional(),fields:z.array(reference).optional()});
const state=z.object({name:identifier,category:z.string()});
const backlog=z.object({workItemTypes:z.array(z.object({name:identifier}))});
const processConfiguration=z.object({portfolioBacklogs:z.array(backlog).optional(),requirementBacklog:backlog.optional(),
  taskBacklog:backlog.optional(),bugWorkItems:backlog.optional(),typeFields:z.record(z.string(),reference).optional()});
const field=reference.extend({type:z.string(),isIdentity:z.boolean().optional(),isPicklist:z.boolean().optional()});
type ClassificationNode={id:number;name:string;attributes?:{startDate?:string|null;finishDate?:string|null};children?:ClassificationNode[]};
const node:z.ZodType<ClassificationNode>=z.lazy(()=>z.object({id:count,name:identifier,
  attributes:z.object({startDate:timestamp.nullish(),finishDate:timestamp.nullish()}).optional(),children:z.array(node).optional()}));

// Fields that the transfer reads into the issue itself.
const nativeFields=new Set(['Microsoft.VSTS.Common.Priority','Microsoft.VSTS.Scheduling.DueDate']);
const kinds=new Map<string,SourceFieldKind>([['string','text'],['plainText','text'],['guid','text'],['html','paragraph'],
  ['integer','number'],['double','number'],['picklistInteger','number'],['picklistDouble','number'],['dateTime','datetime'],
  ['picklistString','single'],['identity','people'],['boolean','unknown'],['treePath','unknown']]);
const categories=new Map<string,SourceStatus['category']>([['Proposed','todo'],['InProgress','in-progress'],['Resolved','in-progress'],
  ['Completed','done'],['Removed','done']]);

function typeLevels(config:z.infer<typeof processConfiguration>) {
  const levels=new Map<string,SourceLevel>();
  const portfolios=config.portfolioBacklogs??[];
  // Backlogs are listed from the top. Taskcup has one level above standard work, so higher portfolios need a mapping.
  portfolios.forEach((portfolio,index)=>{
    for (const type of portfolio.workItemTypes) levels.set(type.name,index===portfolios.length-1?'epic':'unknown');
  });
  for (const type of config.requirementBacklog?.workItemTypes??[]) levels.set(type.name,'standard');
  for (const type of config.taskBacklog?.workItemTypes??[]) levels.set(type.name,'subtask');
  return levels;
}

async function readConfiguration(client:AzureDevOpsClient,project:SourceProject) {
  return read(processConfiguration,await client.json(client.url(project.id,'work/processconfiguration',{},azureVersions.process)));
}

const sessionLevels=new WeakMap<AzureDevOpsClient,Map<string,Promise<Map<string,SourceLevel>>>>();
// The level a work type takes at the top of its own backlog, read once per connection.
export function azureTypeLevels(client:AzureDevOpsClient,project:SourceProject) {
  const known=sessionLevels.get(client)??new Map<string,Promise<Map<string,SourceLevel>>>();
  sessionLevels.set(client,known);
  let levels=known.get(project.id);
  if (!levels) known.set(project.id,levels=readConfiguration(client,project).then(typeLevels));
  return levels;
}

async function classification(client:AzureDevOpsClient,project:SourceProject) {
  const types=read(list(workItemType),await client.json(client.url(project.id,'wit/workitemtypes'))).value;
  const config=await readConfiguration(client,project);
  const levels=typeLevels(config);
  const statuses=new Map<string,SourceStatus>();
  for (const type of types) {
    const path='wit/workitemtypes/'+encodeURIComponent(type.name)+'/states';
    for (const {name,category} of read(list(state),await client.json(client.url(project.id,path,{},azureVersions.states))).value)
      if (!statuses.has(name)) statuses.set(name,{id:name,name,category:categories.get(category)??'in-progress'});
  }
  return {types,config,catalogue:{
    types:types.flatMap((type):SourceType[]=>typeVariants({id:type.name,name:type.name},levels.get(type.name)??'standard')),
    statuses:[...statuses.values()],
  }};
}

async function fields(client:AzureDevOpsClient,project:SourceProject,types:z.infer<typeof workItemType>[],
  config:z.infer<typeof processConfiguration>):Promise<SourceField[]> {
  const used=new Set(types.flatMap(type=>type.fields?.map(f=>f.referenceName)??[]));
  const estimate=config.typeFields?.Effort?.referenceName;
  const catalogue=read(list(field),await client.json(client.url(project.id,'wit/fields'))).value;
  return catalogue.flatMap(({referenceName:id,name,type,isIdentity,isPicklist}):SourceField[]=>{
    if (!used.has(id) || id.startsWith('System.') || nativeFields.has(id)) return [];
    const kind=isIdentity?'people':isPicklist && type==='string'?'single':kinds.get(type)??'unknown';
    return [{id,name,kind,global:true,...kind==='number' && id===estimate && {service:'estimate' as const}}];
  });
}

function flatten(root:ClassificationNode) {
  const result:{node:ClassificationNode;path:string}[]=[];
  const pending=(root.children??[]).map(child=>({node:child,path:child.name}));
  while (pending.length) {
    const next=pending.shift()!;
    result.push(next);
    pending.unshift(...(next.node.children??[]).map(child=>({node:child,path:next.path+'\\'+child.name})));
  }
  return result;
}

async function nodes(client:AzureDevOpsClient,project:SourceProject,group:'Areas'|'Iterations') {
  return flatten(read(node,await client.json(client.url(project.id,'wit/classificationnodes/'+group,{'$depth':'20'}))));
}

const day=86_400_000;
// Iteration dates are calendar days: the finish date is the last working day of the iteration.
export function iterationState(start:number,finish:number,now=Date.now()):SourceSprint['state'] {
  return now<start?'future':now>=finish+day?'closed':'active';
}

export function azureSprint(node:ClassificationNode,path:string):SourceSprint {
  const startDate=node.attributes?.startDate??null,endDate=node.attributes?.finishDate??null;
  // Dates are optional on an iteration: without both of them it has neither started nor finished.
  const state=startDate && endDate?iterationState(Date.parse(startDate),Date.parse(endDate)):'future';
  return {id:String(node.id),name:path,state,calendar:'dates',startDate,endDate,...state==='closed' && endDate && {completeDate:dayEnd(endDate)}};
}

async function catalogues(client:AzureDevOpsClient,project:SourceProject) {
  const components=(await nodes(client,project,'Areas')).map(({node,path}):SourceComponent=>({id:String(node.id),name:path}));
  const sprints=(await nodes(client,project,'Iterations')).map(({node,path})=>azureSprint(node,path));
  return {components,sprints};
}

export async function azureEnvironment(client:AzureDevOpsClient,project:SourceProject):Promise<SourceEnvironment> {
  const {types,config,catalogue}=await classification(client,project);
  return {...catalogue,fields:await fields(client,project,types,config),...await catalogues(client,project)};
}
