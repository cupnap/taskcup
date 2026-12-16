import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldKind,SourceFieldValue} from '../project-environment';
import {SourceFailure} from '../project-source';
import type {GitHubClient} from './github-http';
import {read} from './source-http';

// GitHub Projects fields that repeat issue data (title, assignees, labels, milestone, type and hierarchy)
// are imported from the issue itself.
const kinds=new Map<string,SourceFieldKind>([['TEXT','text'],['NUMBER','number'],['DATE','date'],['SINGLE_SELECT','single'],['ITERATION','single']]);
const projectLimit=20,fieldLimit=50,itemLimit=20,valueLimit=50;

const nodeId=z.string().min(1).max(255).regex(/^[A-Za-z0-9_=-]+$/u);
const label=z.string().min(1).max(255);
const option=z.object({id:z.string().min(1).max(255),name:label});
const fieldShape=z.object({id:nodeId.optional(),name:label.optional(),dataType:z.string().optional(),options:z.array(option).optional(),
  configuration:z.object({iterations:z.array(z.object({id:z.string().min(1).max(255),title:label})),
    completedIterations:z.array(z.object({id:z.string().min(1).max(255),title:label}))}).optional()});
const projectsShape=z.object({repository:z.object({projectsV2:z.object({nodes:z.array(z.object({
  id:nodeId,title:label,closed:z.boolean(),fields:z.object({nodes:z.array(fieldShape.nullable())}),
}).nullable())})}).nullable()});

const fieldQuery=`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){projectsV2(first:${projectLimit}){nodes{
  id title closed fields(first:${fieldLimit}){nodes{
    ... on ProjectV2FieldCommon{id name dataType}
    ... on ProjectV2SingleSelectField{options{id name}}
    ... on ProjectV2IterationField{configuration{iterations{id title} completedIterations{id title}}}
  }}
}}}}`;

export async function githubProjectFields(client:GitHubClient,repo:{owner:string;name:string}):Promise<SourceField[]> {
  let data:unknown;
  try {data=await client.graphql(fieldQuery,{owner:repo.owner,name:repo.name});}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return [];
    throw error;
  }
  const fields:SourceField[]=[];
  for (const project of read(projectsShape,data).repository?.projectsV2.nodes??[]) {
    if (!project) continue;
    for (const field of project.fields.nodes) {
      const kind=field?.dataType?kinds.get(field.dataType):undefined;
      if (!field?.id || !field.name || !kind) continue;
      const options=field.dataType==='ITERATION'
        ?[...field.configuration?.iterations??[],...field.configuration?.completedIterations??[]].map(({id,title})=>({id,name:title}))
        :field.options;
      fields.push({id:field.id,name:project.title+': '+field.name,kind,global:false,...options&&{options}});
    }
  }
  return fields;
}

const valueField=z.object({id:nodeId}).optional();
const value=z.object({text:z.string().nullish(),number:z.number().nullish(),date:z.string().date().nullish(),optionId:z.string().nullish(),
  name:z.string().nullish(),iterationId:z.string().nullish(),title:z.string().nullish(),field:valueField}).partial();
const itemsShape=z.object({projectItems:z.object({nodes:z.array(z.object({fieldValues:z.object({nodes:z.array(value.nullable())})}).nullable())})}).nullable();

function valuesQuery(numbers:number[]) {
  const issues=numbers.map((number,index)=>`i${index}:issue(number:${number}){projectItems(first:${itemLimit}){nodes{fieldValues(first:${valueLimit}){nodes{
    ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{id}}}
    ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{id}}}
    ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{id}}}
    ... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2FieldCommon{id}}}
    ... on ProjectV2ItemFieldIterationValue{iterationId title field{... on ProjectV2FieldCommon{id}}}
  }}}}}`).join(' ');
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${issues}}}`;
}

function fieldValue(row:z.infer<typeof value>,field:SourceField):SourceFieldValue|undefined {
  if (row.text!=null) return row.text;
  if (row.number!=null) return row.number;
  if (row.date!=null) return row.date;
  const id=row.optionId??row.iterationId,name=row.name??row.title;
  if (id && name && field.kind==='single') return {id,name};
}

// Values of the fields declared by the environment. Issues without readable project data keep their values.
export async function githubFieldValues(client:GitHubClient,repo:{owner:string;name:string},numbers:number[],environment:SourceEnvironment|undefined) {
  const result=new Map<number,Record<string,SourceFieldValue>>();
  const declared=new Map(environment?.fields?.map(field=>[field.id,field]));
  if (!declared.size || !numbers.length) return result;
  let data:unknown;
  try {data=await client.graphql(valuesQuery(numbers),{owner:repo.owner,name:repo.name});}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return result;
    throw error;
  }
  const repository=read(z.object({repository:z.record(z.string(),itemsShape).nullable()}),data).repository;
  if (!repository) return result;
  numbers.forEach((number,index)=>{
    const issue=repository['i'+index];
    if (!issue) return;
    const values:Record<string,SourceFieldValue>=Object.fromEntries([...declared.keys()].map(id=>[id,null]));
    for (const item of issue.projectItems.nodes) for (const row of item?.fieldValues.nodes??[]) {
      const field=row?.field?.id?declared.get(row.field.id):undefined;
      const converted=row && field?fieldValue(row,field):undefined;
      if (field && converted!==undefined) values[field.id]=converted;
    }
    result.set(number,values);
  });
  return result;
}
