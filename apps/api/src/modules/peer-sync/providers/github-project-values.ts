import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import {SourceFailure,type SourceValue} from '../project-source';
import type {GitHubClient} from './github-http';
import {attempt,connectionShape,everyNode,isUnread,lostWithin,pageInfo,rateLimit,readable,split,within,worse,type Connection,type Readable,type Unread} from './github-connections';
import {issueFieldSelection,issueFieldValue} from './github-issue-field-values';
import {projectAccess,projectShape} from './github-project-access';
import {githubSprintId,nodeId} from './github-project-fields';
import {githubProjectSchema,type GitHubProjectSchema} from './github-project-schema';
import {interrupted} from './record-budget';
import {read} from './source-http';

const itemPage=20,valuePage=30,projectPage=100;
const option=z.object({id:z.string(),name:z.string()});
const value=z.object({text:readable(z.string()),number:readable(z.number()),date:readable(z.string().date()),optionId:readable(z.string()),
  name:readable(z.string()),iterationId:readable(z.string()),title:readable(z.string()),options:readable(z.array(option)),
  issueFieldValue:z.unknown(),field:readable(z.object({id:nodeId}).partial())}).partial();
type Value=z.output<typeof value>;
const valuesShape=connectionShape(value);
const itemShape=z.object({id:nodeId,fieldValues:readable(valuesShape),project:readable(z.object({id:nodeId,title:z.string(),...projectShape}))});
const itemsShape=readable(connectionShape(itemShape));
const issueShape=readable(z.object({projectItems:itemsShape}));
const issuesShape=z.object({repository:readable(z.record(z.string(),z.unknown()))});
const moreItemsShape=z.object({repository:readable(z.object({issue:issueShape}))});
const moreValuesShape=z.object({node:readable(z.object({fieldValues:readable(valuesShape)}))});
const linkedShape=z.object({repository:readable(z.object({projectsV2:readable(connectionShape(z.object({id:nodeId})))}))});

export type GitHubProjectValues=Pick<SourceIssueEnvironment,'fields'|'sprints'|'unread'|'unlinked'|'reread'>;
type Repository={owner:string;name:string};
type Item=z.output<typeof itemShape>;
type Items=z.output<typeof itemsShape>;
type Values={nodes:Value[];gap:Unread|undefined};
// What the projects of one issue say. Whole: no item is missing, so a project without one does not hold the issue.
type Reading={rows:Value[];read:Set<string>;partial:Set<string>;whole:boolean;gap:Unread|undefined;unlinked:SourceValue[]};

function selections({multiSelect,issueValues,visibility}:GitHubProjectSchema) {
  const field='field{... on ProjectV2FieldCommon{id}}';
  const values=`${pageInfo} nodes{
    ... on ProjectV2ItemFieldTextValue{text ${field}}
    ... on ProjectV2ItemFieldNumberValue{number ${field}}
    ... on ProjectV2ItemFieldDateValue{date ${field}}
    ... on ProjectV2ItemFieldSingleSelectValue{optionId name ${field}}
    ... on ProjectV2ItemFieldIterationValue{iterationId title ${field}}${multiSelect?`
    ... on ProjectV2ItemFieldMultiSelectValue{options{id name} ${field}}`:''}${issueValues.size?`
    ... on ProjectV2ItemIssueFieldValue{issueFieldValue{${issueFieldSelection(issueValues,visibility.length>0)}} ${field}}`:''}
  }`;
  return {values,items:`${pageInfo} nodes{id project{id title public} fieldValues(first:${valuePage}){${values}}}`};
}

function fieldValue(row:Value,field:SourceField):SourceFieldValue|undefined {
  if (row.issueFieldValue!==undefined) return issueFieldValue(row.issueFieldValue,field);
  const {text,number,date,options,optionId,iterationId,name,title}=row;
  for (const plain of [text,number,date]) if (plain!=null && !isUnread(plain)) return plain;
  if (options && !isUnread(options) && field.kind==='multiple') return options.length?options.map(({id,name})=>({id,name})):null;
  const id=optionId??iterationId,label=name??title;
  if (id && label && !isUnread(id) && !isUnread(label) && field.kind==='single') return {id,name:label};
}

// A field without a value is empty only when the project that shows it was read; otherwise its value is not known.
function convert({rows,read,partial,whole,gap,unlinked}:Reading,declared:readonly SourceField[]):GitHubProjectValues {
  const given=new Map(rows.flatMap(row=>row.field && !isUnread(row.field) && row.field.id?[[row.field.id,row] as const]:[]));
  const fields:Record<string,SourceFieldValue>={},unread:string[]=[];
  let sprints:string[]|undefined;
  for (const field of declared) {
    const row=given.get(field.id);
    const known=field.container!==undefined && read.has(field.container) || whole && (field.container===undefined?!partial.size:!partial.has(field.container));
    if (field.readable===false) {
      fields[field.id]=null;
      if (field.service==='sprint') sprints=[];
    } else if (field.unread) continue;
    else if (field.service==='sprint') {
      if (row?.iterationId && !isUnread(row.iterationId)) sprints=[githubSprintId(field.id,row.iterationId)];
      else if (known && !isUnread(row?.iterationId)) sprints=[];
      else unread.push(field.id);
    } else {
      const converted=row && fieldValue(row,field);
      if (converted!==undefined) fields[field.id]=converted;
      else if (row?.issueFieldValue!==undefined || lostWithin(row) || !row && !known) unread.push(field.id);
      else fields[field.id]=null;
    }
  }
  return {fields,unlinked,...sprints&&{sprints},...unread.length&&{unread},...unread.length && gap==='failed'&&{reread:true as const}};
}

export type GitHubValueReader=(number:number,nothingBefore:boolean)=>Promise<GitHubProjectValues|undefined>;
type Attempt={repeated:boolean;expired:()=>boolean};

// Reads the values of the fields the environment declares, for issues asked for together. Further pages are read issue by issue,
// so a limit reached on the way costs no issue that is already complete.
export async function githubProjectValues(client:GitHubClient,repo:Repository,numbers:number[],environment:SourceEnvironment,
  {repeated,expired}:Attempt):Promise<GitHubValueReader> {
  const declared=(environment.fields??[]).filter(field=>field.service!=='assignees');
  const schema=split(await attempt(()=>githubProjectSchema(client))).value;
  if (!schema || !declared.length && environment.incomplete) return async()=>undefined;
  const containers=new Set(declared.map(field=>field.container));
  const {values,items}=selections(schema);
  const moreItems=`query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){projectItems(first:${itemPage},after:$after){${items}}}}}`;
  const moreValues=`query($id:ID!,$after:String){node(id:$id){... on ProjectV2Item{fieldValues(first:${valuePage},after:$after){${values}}}}}`;
  const linkedProjects=`query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){projectsV2(first:${projectPage},after:$after){${pageInfo} nodes{id}}}}`;
  const first=new Map<number,Items>(),failures=new Map<number,unknown>();
  let visibility:unknown;

  // A query GitHub finds too heavy, or fails to answer once more, is asked again for half of the issues.
  async function readTogether(issues:number[]):Promise<void> {
    const aliases=issues.map((number,index)=>`i${index}:issue(number:${number}){projectItems(first:${itemPage}){${items}}}`).join(' ');
    const half=Math.ceil(issues.length/2),halves=async()=>{
      await readTogether(issues.slice(0,half));
      await readTogether(issues.slice(half));
    };
    let answer;
    try {
      answer=split(await attempt(async()=>read(issuesShape,
        await client.graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){visibility ${aliases}}}`,{...repo})).repository));
    } catch (error) {
      if (!repeated || !interrupted(error) || error instanceof SourceFailure && error.detail===rateLimit) throw error;
      if (issues.length>1 && !expired()) return halves();
      for (const number of issues) failures.set(number,error);
      return;
    }
    if (answer.lost==='failed' && issues.length>1) return halves();
    if (visibility===undefined || isUnread(visibility)) visibility=answer.value?.visibility;
    for (const [index,number] of issues.entries())
      first.set(number,answer.lost?{unread:answer.lost}:within(read(issueShape,answer.value!['i'+index]),issue=>issue.projectItems));
  }

  // An issue that needs more queries than one call allows would stop the page at the same place forever. When nothing else can be
  // read before it, it goes on without the rest of its values.
  function queries(first:boolean) {
    let spent=false;
    return async<T>(query:()=>Promise<Readable<T>>):Promise<Readable<T>>=>{
      if (spent) return {unread:'failed'};
      try {
        if (expired()) throw new SourceFailure('retry');
        return await query();
      } catch (error) {
        if (!interrupted(error) || !first || !repeated && !expired()) throw error;
        spent=true;
        return {unread:'failed'};
      }
    };
  }
  type Ask=ReturnType<typeof queries>;

  let linked:Awaited<ReturnType<typeof everyNode<{id:string}>>>|undefined;
  const readLinked=async(after:string|null)=>within(read(linkedShape,await client.graphql(linkedProjects,{...repo,after})).repository,repository=>repository.projectsV2);
  // Only a list read in full can tell that a project is not in it.
  async function isLinked(id:string,ask:Ask) {
    if (containers.has(id)) return true;
    if (!linked || linked.gap) linked=await everyNode(await attempt(()=>ask(()=>readLinked(null))),after=>ask(()=>readLinked(after)));
    return linked.gap!==undefined || linked.nodes.some(project=>project.id===id);
  }

  await readTogether(numbers);
  return async (number,nothingBefore)=>{
    const ask=queries(nothingBefore),failure=failures.get(number);
    const items=failure?await ask<Connection<Item>>(()=>Promise.reject(failure)):first.get(number);
    const found=await everyNode(items,after=>ask(async()=>
      within(within(read(moreItemsShape,await client.graphql(moreItems,{...repo,number,after})).repository,repository=>repository.issue),issue=>issue.projectItems)));
    const reading:Reading={rows:[],read:new Set(),partial:new Set(),whole:!found.gap,gap:found.gap,unlinked:[]};
    for (const item of found.nodes) {
      const {value:project,lost}=split(item.project);
      if (!project) {
        reading.whole=false;
        reading.gap=worse(reading.gap,lost);
        continue;
      }
      if (!await isLinked(project.id,ask)) {
        reading.unlinked.push({id:project.id,name:project.title});
        continue;
      }
      const access=projectAccess(project,visibility);
      if (access==='closed') {
        reading.read.add(project.id);
        continue;
      }
      const {nodes,gap}:Values=access==='unknown'?{nodes:[],gap:'failed'}
        :await everyNode(item.fieldValues,after=>ask(async()=>within(read(moreValuesShape,await client.graphql(moreValues,{id:item.id,after})).node,node=>node.fieldValues)));
      // A value without its field can belong to any field of the project.
      const stray=nodes.reduce<Unread|undefined>((found,row)=>isUnread(row.field)?worse(found,row.field.unread):found,gap);
      reading.rows.push(...nodes);
      reading.gap=worse(reading.gap,nodes.reduce((found,row)=>worse(found,lostWithin(row)),gap));
      (stray?reading.partial:reading.read).add(project.id);
    }
    return convert(reading,declared);
  };
}
