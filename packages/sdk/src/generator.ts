import type {OperationDetails} from './index.js';

type JsonObject = Record<string,unknown>;
type ApiOperation = {details:OperationDetails; input:string; output:string};
const object = (value:unknown):JsonObject=>value && typeof value==='object' && !Array.isArray(value) ? value as JsonObject : {};
const array = (value:unknown):unknown[]=>Array.isArray(value) ? value : [];
const stringify = JSON.stringify;
const methods = new Set(['get','head','post','put','patch','delete','options','trace']);

function literal(value:unknown):string {
  return value===null || ['string','number','boolean'].includes(typeof value) ? stringify(value) : 'unknown';
}

function typeFor(input:unknown, components:JsonObject, depth = 0):string {
  if (input===false) return 'never';
  if (depth>30) return 'unknown';
  const shape = object(input);
  const next = (value:unknown)=>typeFor(value,components,depth+1);
  if (typeof shape.$ref==='string') {
    const name = shape.$ref.replace(/^#\/components\/schemas\//,'').replaceAll('~1','/').replaceAll('~0','~');
    return Object.hasOwn(components,name) ? 'Components['+stringify(name)+']' : 'unknown';
  }
  if (Object.hasOwn(shape,'const')) return literal(shape.const);
  if (Array.isArray(shape.enum)) return shape.enum.length ? '('+shape.enum.map(literal).join(' | ')+')' : 'never';
  if (Array.isArray(shape.anyOf)) return '('+shape.anyOf.map(next).join(' | ')+')';
  if (Array.isArray(shape.oneOf)) return '('+shape.oneOf.map(next).join(' | ')+')';
  if (Array.isArray(shape.allOf)) return '('+shape.allOf.map(next).join(' & ')+')';
  if (Array.isArray(shape.type)) return '('+shape.type.map(type=>next({...shape,type})).join(' | ')+')';
  switch (shape.type) {
    case 'null': return 'null';
    case 'number':
    case 'integer': return 'number';
    case 'boolean': return 'boolean';
    case 'string': return shape.format==='binary' ? 'Blob' : 'string';
    case 'array': {
      const tuple = shape.prefixItems ?? (Array.isArray(shape.items) ? shape.items : undefined);
      if (Array.isArray(tuple)) return '['+tuple.map(next).join(', ')+']';
      return 'Array<'+next(shape.items)+'>';
    }
    case 'object': return objectType(shape,components,depth);
    default: return shape.properties ? objectType(shape,components,depth) : 'unknown';
  }
}

function objectType(schema:JsonObject, components:JsonObject, depth:number) {
  const required = new Set(array(schema.required));
  const props = Object.entries(object(schema.properties)).map(([name,shape])=>
    stringify(name)+(required.has(name) ? ': ' : '?: ')+typeFor(shape,components,depth+1));
  const extras = schema.additionalProperties;
  if (props.length===0) return extras===false ? 'Record<string, never>' : 'Record<string, '+typeFor(extras,components,depth+1)+'>';
  if (extras===true) props.push('[key: string]: unknown');
  return '{ '+props.join('; ')+' }';
}

function responseType(content:JsonObject, media:string, components:JsonObject) {
  if (media.includes('json')) return typeFor(object(content[media]).schema,components);
  if (media.startsWith('text/') || media.includes('xml')) return 'string';
  return 'ArrayBuffer';
}

function operationFor(
  method:string, template:string, model:JsonObject, defaults:{server:string;parameters:unknown[];security:unknown[]}, components:JsonObject,
):ApiOperation {
  const server = object(array(model.servers)[0]).url ?? defaults.server;
  if (typeof server!=='string' || !/^\/(?!\/)[^?#\\]*$/.test(server)) throw Error('OpenAPI server must be a path on the Taskcup origin');
  const security = (model.security===undefined ? defaults.security : array(model.security)).map(item=>Object.keys(object(item)));
  const body = object(model.requestBody);
  const [bodyMedia,bodyModel] = Object.entries(object(body.content))[0] ?? [];
  const bodySchema = object(bodyModel).schema;
  const files = bodyMedia==='multipart/form-data'
    ? Object.entries(object(object(bodySchema).properties)).flatMap(([name,value])=>object(value).format==='binary' ? [name] : [])
    : undefined;
  const inputFields: {key:string;type:string;required:boolean}[] = [];
  const binds:OperationDetails['binds'] = [];
  for (const [location,key] of [['path','path'],['query','query'],['header','headers']] as const) {
    const parameters = new Map<string,JsonObject>();
    for (const item of [...defaults.parameters,...array(model.parameters)]) {
      const parameter = object(item);
      if (parameter.in===location && typeof parameter.name==='string') parameters.set(parameter.name,parameter);
    }
    if (location==='path') for (const [,name] of template.matchAll(/{([^{}]+)}/g))
      if (!parameters.has(name!)) parameters.set(name!,{schema:{type:'string'}});
    if (parameters.size===0) continue;
    let required = false;
    const fields = [...parameters].map(([name,parameter])=>{
      const needed = location==='path' || parameter.required===true;
      required ||= needed;
      binds.push({location,name,required:needed});
      return stringify(name)+(needed ? ': ' : '?: ')+typeFor(parameter.schema,components);
    });
    inputFields.push({key,type:'{ '+fields.join('; ')+' }',required});
  }
  if (bodyMedia) {
    const bodyType = typeFor(bodySchema,components);
    inputFields.push({
      key:'body',type:bodyMedia==='multipart/form-data' ? 'FormData | '+bodyType : bodyType,required:body.required===true,
    });
  }

  const output = new Set<string>();
  let accept:string|undefined;
  for (const [status,result] of Object.entries(object(model.responses))) {
    if (!/^[23](?:\d\d|XX)$/.test(status)) continue;
    const content = object(object(result).content);
    const mediaTypes = Object.keys(content);
    if (method==='head' || status==='204' || status==='205' || status.startsWith('3') || !mediaTypes.length) {
      output.add('undefined');
      continue;
    }
    accept ??= mediaTypes.find(media=>media.includes('json')) ?? mediaTypes[0];
    for (const media of mediaTypes) output.add(responseType(content,media,components));
  }
  return {
    details:{
      method:method.toUpperCase(),template,server,security:[...new Set(security.flat())],
      credentialsOptional:security.length===0 || security.some(requirement=>requirement.length===0),binds,accept,
      ...(bodyMedia && {body:{media:bodyMedia,required:body.required===true,files}}),
    },
    input:'{ '+inputFields.map(field=>field.key+(field.required ? ': ' : '?: ')+field.type).join('; ')+' }',
    output:output.size ? [...output].join(' | ') : 'unknown',
  };
}

function parseDocument(input:unknown) {
  const doc = object(input);
  if (typeof doc.openapi!=='string' || !/^3\.1\./.test(doc.openapi) || !doc.paths)
    throw Error('Expected a Taskcup OpenAPI 3.1 document');
  const components = object(object(doc.components).schemas);
  const defaultServer = object(array(doc.servers)[0]).url ?? '/api';
  if (typeof defaultServer!=='string') throw Error('Expected a Taskcup API base path');
  const operations = new Map<string,ApiOperation>();
  for (const [path,item] of Object.entries(object(doc.paths))) {
    const routes = object(item);
    const server = object(array(routes.servers)[0]).url ?? defaultServer;
    if (typeof server!=='string') throw Error('Expected a Taskcup API base path');
    for (const [method,entry] of Object.entries(routes)) {
      if (!methods.has(method)) continue;
      const operation = operationFor(method,path,object(entry),{
        server,parameters:array(routes.parameters),security:array(doc.security),
      },components);
      operations.set(method.toUpperCase()+' '+path,operation);
    }
  }
  return {components,operations};
}

export function operationCatalog(document:unknown) {
  return new Map([...parseDocument(document).operations].map(([key,{details}])=>[key,details]));
}

export function generateTaskcupSdk(document:unknown) {
  const {components,operations} = parseDocument(document);
  const schemas = Object.entries(components).map(([name,shape])=>
    '  '+stringify(name)+': '+typeFor(shape,components)+';').join('\n');
  const routes = [...operations].map(([key,operation])=>
    '  '+stringify(key)+': { input: '+operation.input+'; output: '+operation.output+' };').join('\n');
  const details = stringify(Object.fromEntries([...operations].map(([key,operation])=>[key,operation.details])),null,2);
  return [
    '// Generated from Taskcup OpenAPI 3.1 by taskcup generate.',
    'import { createClient, type ClientOptions, type OperationDetails } from "@taskcup/sdk";',
    '',
    'export interface Components {\n'+schemas+'\n}',
    '',
    'export type TaskcupOperations = {\n'+routes+'\n};',
    '',
    'const operations: Record<keyof TaskcupOperations, OperationDetails> = '+details+';',
    '',
    'export function createTaskcup(options: ClientOptions) {',
    '  return createClient<TaskcupOperations>(options, operations);',
    '}',
    '',
  ].join('\n');
}
