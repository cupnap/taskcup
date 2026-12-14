import {z} from 'zod';

type Parameter = {in:string;name:string;required:boolean;schema:unknown;example?:unknown};
type Operation = {
  operationId:string; tags:readonly (string|undefined)[];
  'x-permission':string; 'x-token-scopes':readonly string[];
  servers?:readonly {url:string}[];
  security:readonly Record<string,string[]>[];
  parameters:readonly Parameter[];
  requestBody?:{content:Record<string,{schema:unknown}>};
};
type Document = {
  info:{title:string;version:string};
  servers:readonly {url:string}[];
  components:{schemas:Record<string,unknown>};
  paths:Record<string,Record<string,Operation>>;
};
type JsonSchema = {
  $ref?:string; type?:string; format?:string; const?:unknown; enum?:unknown[];
  default?:unknown; examples?:unknown[]; minimum?:number; required?:string[];
  properties?:Record<string,JsonSchema>; items?:JsonSchema; anyOf?:JsonSchema[]; oneOf?:JsonSchema[];
};
const authSchema = z.object({
  type:z.enum(['noauth','bearer','basic']),
  bearer:z.array(z.object({key:z.string(),value:z.string(),type:z.literal('string')})).optional(),
  basic:z.array(z.object({key:z.string(),value:z.string(),type:z.literal('string')})).optional(),
});
const requestSchema = z.object({
  method:z.string(),
  auth:authSchema,
  header:z.array(z.object({key:z.string(),value:z.string(),disabled:z.boolean().optional()})),
  url:z.object({
    raw:z.string(), host:z.array(z.string()), path:z.array(z.string()),
    variable:z.array(z.object({key:z.string(),value:z.string()})),
    query:z.array(z.object({key:z.string(),value:z.string(),disabled:z.boolean()})),
  }),
  body:z.object({
    mode:z.enum(['raw','formdata','urlencoded']),raw:z.string().optional(),
    options:z.object({raw:z.object({language:z.string()})}).optional(),
    formdata:z.array(z.object({key:z.string(),type:z.string(),src:z.array(z.string()).optional()})).optional(),
    urlencoded:z.array(z.object({key:z.string(),value:z.string(),type:z.string(),disabled:z.boolean()})).optional(),
  }).optional(),
  description:z.string(),
});
export const postmanCollectionSchema = z.object({
  info:z.object({name:z.string(),schema:z.string(),version:z.string(),description:z.string()}),
  variable:z.array(z.object({key:z.string(),value:z.string(),type:z.string()})),
  item:z.array(z.object({name:z.string(),item:z.array(z.object({name:z.string(),request:requestSchema}))})),
});

function sample(schema:JsonSchema = {}, components:Record<string,unknown>, depth = 0):unknown {
  if (depth>5) return null;
  if (schema.$ref?.startsWith('#/components/schemas/')) {
    const property = schema.$ref.slice('#/components/schemas/'.length).replace(/~1/g,'/').replace(/~0/g,'~');
    return sample(components[property] as JsonSchema|undefined,components,depth+1);
  }
  if (Object.hasOwn(schema,'const')) return schema.const;
  if (Object.hasOwn(schema,'default')) return schema.default;
  if (schema.examples?.length) return schema.examples[0];
  if (schema.enum?.length) return schema.enum[0];
  const alternatives = schema.anyOf ?? schema.oneOf;
  const option = alternatives?.find(choice=>choice.type!=='null') ?? alternatives?.[0];
  if (option) return sample(option,components,depth+1);
  switch (schema.type) {
    case 'object':
      return Object.fromEntries((schema.required ?? []).map(key=>[key,sample(schema.properties?.[key],components,depth+1)]));
    case 'array': return [];
    case 'integer':
    case 'number': return schema.minimum ?? 0;
    case 'boolean': return false;
    case 'null': return null;
    default:
      if (schema.format==='uuid') return '00000000-0000-4000-8000-000000000000';
      if (schema.format==='date-time') return '2025-01-01T00:00:00Z';
      if (schema.format==='email') return 'user@example.test';
      return '';
  }
}

function plain(value:unknown) {
  return typeof value==='string' ? value : JSON.stringify(value) ?? '';
}

function authFor(security:Operation['security']):z.infer<typeof authSchema> {
  const scheme = (key:string)=>security.some(requirement=>Object.hasOwn(requirement,key));
  const parameter = (key:string,value:string)=>({key,value:'{{'+value+'}}',type:'string' as const});
  if (scheme('jiraTokenBasic'))
    return {type:'basic',basic:[parameter('username','jiraUsername'),parameter('password','token')]};
  if (scheme('bearerAuth')) return {type:'bearer',bearer:[parameter('token','token')]};
  if (scheme('oauth2')) return {type:'bearer',bearer:[parameter('token','oauthAccessToken')]};
  if (scheme('oauthClientBasic'))
    return {type:'basic',basic:[parameter('username','oauthClientId'),parameter('password','oauthClientSecret')]};
  return {type:'noauth'};
}

function requestFor(path:string, verb:string, operation:Operation, document:Document):z.infer<typeof requestSchema> {
  const components = document.components.schemas;
  const root = (operation.servers?.[0]?.url ?? document.servers[0]?.url ?? '').replace(/\/$/,'');
  const template = root+path.replace(/{(\w+)}/g,':$1');
  const method = verb.toUpperCase();
  const value = (parameter:Parameter)=>plain(parameter.example ?? sample(parameter.schema as JsonSchema,components));
  const query = operation.parameters.filter(parameter=>parameter.in==='query')
    .map(parameter=>({key:parameter.name,value:value(parameter),disabled:!parameter.required && parameter.example===undefined}));
  const header:z.infer<typeof requestSchema>['header'] = operation.parameters.filter(parameter=>parameter.in==='header')
    .map(parameter=>({key:parameter.name,value:value(parameter),disabled:!parameter.required}));
  const auth = authFor(operation.security);
  if (auth.type==='noauth' && operation.security.some(requirement=>Object.hasOwn(requirement,'cookieAuth')))
    header.push({key:'Cookie',value:'taskcup_session={{sessionToken}}'});
  if (auth.type==='noauth' && !['get','head','options'].includes(verb)) {
    if (!header.some(entry=>entry.key.toLowerCase()==='origin'))
      header.push({key:'Origin',value:'{{baseUrl}}'});
    if (!header.some(entry=>entry.key.toLowerCase()==='x-taskcup-request'))
      header.push({key:'X-Taskcup-Request',value:'1'});
  }
  const [media,model] = Object.entries(operation.requestBody?.content ?? {})[0] ?? [];
  const schema = model?.schema as JsonSchema|undefined;
  let body:z.infer<typeof requestSchema>['body'];
  if (media==='multipart/form-data') {
    body = {mode:'formdata',formdata:Object.entries(schema?.properties ?? {}).map(([key,field])=>
      field.format==='binary' ? {key,type:'file',src:[]} : {key,type:'text'})};
  } else if (media==='application/x-www-form-urlencoded') {
    body = {mode:'urlencoded',urlencoded:Object.entries(schema?.properties ?? {}).map(([key,field])=>({
      key,type:'text',value:plain(sample(field,components)),disabled:!schema?.required?.includes(key),
    }))};
  } else if (media) {
    header.push({key:'Content-Type',value:media});
    body = {mode:'raw',raw:JSON.stringify(sample(schema,components),null,2),options:{raw:{language:'json'}}};
  }
  const enabledQuery = query.filter(entry=>!entry.disabled)
    .map(({key,value})=>encodeURIComponent(key)+'='+encodeURIComponent(value)).join('&');
  return {
    method,auth,header,body,
    url:{
      raw:'{{baseUrl}}'+template+(enabledQuery ? '?'+enabledQuery : ''),host:['{{baseUrl}}'],
      path:template.split('/').filter(Boolean),query,
      variable:operation.parameters.filter(parameter=>parameter.in==='path').map(parameter=>({key:parameter.name,value:value(parameter)})),
    },
    description:[
      operation.operationId,
      'Permission: '+operation['x-permission'],
      operation['x-token-scopes'].length ? 'Token scopes: '+operation['x-token-scopes'].join(', ') : '',
    ].filter(Boolean).join('\n'),
  };
}

export function postmanCollection(document:Document):z.infer<typeof postmanCollectionSchema> {
  type Folder = z.infer<typeof postmanCollectionSchema>['item'][number];
  const folders = new Map<string,Folder>();
  for (const [path, operations] of Object.entries(document.paths)) {
    for (const [verb, operation] of Object.entries(operations)) {
      const name = operation.tags[0] || 'API';
      const folder:Folder = folders.get(name) ?? {name,item:[]};
      folder.item.push({name:verb.toUpperCase()+' '+path,request:requestFor(path,verb,operation,document)});
      folders.set(name,folder);
    }
  }
  return {
    info:{
      name:document.info.title,version:document.info.version,
      schema:'https://schema.postman.com/json/collection/v2.1.0/collection.json',
      description:'Set baseUrl to the Taskcup origin and enter credentials in your local Postman environment. '+
        'Bearer requests use token or oauthAccessToken. Cookie-only operations require a taskcup_session value in sessionToken. '+
        'Jira-compatible requests use jiraUsername (email or account UUID) and token.',
    },
    variable:[
      {key:'baseUrl',value:'http://localhost:5173',type:'string'},
      ...['token','sessionToken','oauthAccessToken','oauthClientId','oauthClientSecret','jiraUsername']
        .map(key=>({key,value:'',type:'string'})),
    ],
    item:[...folders.values()],
  };
}
