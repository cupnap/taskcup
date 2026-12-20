import {z} from 'zod';
import type {GitHubClient} from './github-http';
import {read} from './source-http';

// A server refuses a whole query that names a type it lacks, and GitHub Enterprise Server releases trail GitHub.com.
// https://docs.github.com/en/graphql/guides/introspection-to-the-graphql-api: __type is null for an unknown type.
const names=z.array(z.object({name:z.string()})).nullish();
const members=z.object({possibleTypes:names}).nullish(),keys=z.object({fields:names}).nullish();
// The kinds of project fields that can show an issue field.
const shownBy=['ProjectV2Field','ProjectV2SingleSelectField','ProjectV2MultiSelectField'] as const;
const schemaShape=z.object({value:members,issueValue:members,field:keys,issueField:keys,shown0:keys,shown1:keys,shown2:keys});
const schemaQuery=`query{value:__type(name:"ProjectV2ItemFieldValue"){possibleTypes{name}}
  issueValue:__type(name:"ProjectV2IssueFieldValues"){possibleTypes{name}} field:__type(name:"ProjectV2FieldCommon"){fields{name}}
  issueField:__type(name:"IssueFieldCommon"){fields{name}} ${shownBy.map((type,index)=>`shown${index}:__type(name:"${type}"){fields{name}}`).join(' ')}}`;

// Visibility: the project field types that tell who sees the issue field behind them, none on a server that does not.
export type GitHubProjectSchema={multiSelect:boolean;issueFields:boolean;issueValues:ReadonlySet<string>;visibility:readonly string[]};
const known=new WeakMap<GitHubClient,Promise<GitHubProjectSchema>>();

async function inspect(client:GitHubClient):Promise<GitHubProjectSchema> {
  const schema=read(schemaShape,await client.graphql(schemaQuery,{}));
  const values=new Set(schema.value?.possibleTypes?.map(type=>type.name));
  const has=(type:z.output<typeof keys>,name:string)=>Boolean(type?.fields?.some(row=>row.name===name));
  const shown=[schema.shown0,schema.shown1,schema.shown2];
  return {multiSelect:values.has('ProjectV2ItemFieldMultiSelectValue'),issueFields:has(schema.field,'isIssueField'),
    issueValues:new Set(values.has('ProjectV2ItemIssueFieldValue')?schema.issueValue?.possibleTypes?.map(type=>type.name):[]),
    visibility:has(schema.issueField,'visibility')?shownBy.filter((_type,index)=>has(shown[index],'issueField')):[]};
}

export function githubProjectSchema(client:GitHubClient) {
  let schema=known.get(client);
  if (!schema) {
    schema=inspect(client);
    schema.catch(()=>known.delete(client));
    known.set(client,schema);
  }
  return schema;
}
