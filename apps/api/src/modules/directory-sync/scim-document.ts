import {z} from 'zod';
import {taskcupNumber,urlCheck} from '@taskcup/shared';
import {apiResource} from '../../core/oauth-resources';
import {groupInput,invalid,listOutput,schemas,userInput,collection,type Resource} from './scim-schemas';
import type {GroupRecord,UserRecord} from './records';

export type Selection = {attributes?:string;excludedAttributes?:string};
function attributeParts(input:string) {
  if (input.toLowerCase().startsWith(schemas.enterprise.toLowerCase()+':'))
    return [schemas.enterprise,...input.slice(schemas.enterprise.length+1).split('.')];
  if (input.toLowerCase()===schemas.enterprise.toLowerCase()) return [schemas.enterprise];
  for (const prefix of [schemas.user,schemas.group]) {
    if (input.toLowerCase().startsWith(prefix.toLowerCase()+':')) return input.slice(prefix.length+1).split('.');
  }
  return input.split('.');
}

type Attributes = Record<string,unknown>;
function project(value:unknown,paths:string[][],include:boolean):unknown {
  if (Array.isArray(value)) return value.map(item=>project(item,paths,include));
  if (!value || typeof value!=='object') return value;
  const result:Attributes = {};
  for (const [key,entry] of Object.entries(value)) {
    const matching = paths.filter(path=>path[0]?.toLowerCase()===key.toLowerCase());
    if (matching.some(path=>path.length===1)) {
      if (include) result[key] = entry;
    } else if (matching.length) {
      result[key] = project(entry,matching.map(path=>path.slice(1)),include);
    } else if (!include) result[key] = entry;
  }
  return result;
}

export function select(query:Selection) {
  const {attributes,excludedAttributes} = query;
  if (attributes && excludedAttributes) throw invalid('invalidValue','Use one SCIM attribute selection');
  const include = !!attributes;
  const paths = (attributes || excludedAttributes || '').split(',').map(value=>value.trim()).filter(Boolean).map(attributeParts);
  return <T extends {id:string;schemas:string[]}>(resource:T):Partial<T>&Pick<T,'id'|'schemas'> => {
    if (!paths.length) return resource;
    return {...project(resource,paths,include) as Partial<T>,id:resource.id,schemas:resource.schemas};
  };
}

export const scimRoot = () => apiResource()+'/scim/v2';
export const resourceLocation = (resource:Resource,id:string) => scimRoot()+'/'+collection(resource)+'/'+id;
function metadata(resource:Resource,row:UserRecord|GroupRecord) {
  return {resourceType:resource,created:row.createdAt.toISOString(),lastModified:row.changedAt.toISOString(),
    location:resourceLocation(resource,row.id)};
}

export type Related = {value:string;type:'User'|'Group'|'direct'|'indirect';display?:string};
function withRef(member:Related) {
  const resource = member.type === 'User' ? 'User':'Group';
  return {...member,$ref:resourceLocation(resource,member.value)};
}

export function userDocument(row:UserRecord,groups:Related[]=[]) {
  const saved = userInput.partial().parse(row.profile);
  const uris = [schemas.user,...(saved[schemas.enterprise]?[schemas.enterprise]:[])];
  return {
    ...saved,schemas:uris,id:row.id,userName:saved.userName??row.email,displayName:row.name,active:row.active,
    emails:saved.emails?.length?saved.emails:[{value:row.email,primary:true}],
    externalId:row.externalId??undefined,groups:groups.map(withRef),meta:metadata('User',row),
  };
}

export function groupDocument(row:GroupRecord,members:Related[]=[]) {
  return {schemas:[schemas.group],id:row.id,displayName:row.name,externalId:row.externalId??undefined,
    members:members.map(withRef),meta:metadata('Group',row)};
}

export function listDocument<T>(resources:T[],total=resources.length,startIndex=1) {
  return {schemas:[schemas.list],totalResults:total,startIndex,itemsPerPage:resources.length,Resources:resources};
}

const capability = z.object({supported:z.boolean()});
const meta = z.object({resourceType:z.string(),location:z.string().check(urlCheck)});
const configSchema = z.object({
  schemas:z.array(z.string()),patch:capability,bulk:capability.extend({maxOperations:taskcupNumber(),maxPayloadSize:taskcupNumber()}),
  filter:capability.extend({maxResults:taskcupNumber()}),changePassword:capability,sort:capability,etag:capability,
  authenticationSchemes:z.array(z.object({type:z.string(),name:z.string(),description:z.string(),specUri:z.string().check(urlCheck),primary:z.boolean()})),
  meta,
});
export {configSchema};
export function serviceProviderConfig(maxResults:number) {
  return {
    schemas:[schemas.config],patch:{supported:true},bulk:{supported:false,maxOperations:0,maxPayloadSize:0},
    filter:{supported:true,maxResults},changePassword:{supported:false},sort:{supported:true},etag:{supported:false},
    authenticationSchemes:[{type:'oauthbearertoken',name:'Bearer token',description:'Taskcup directory provisioning service account token',
      specUri:'https://www.rfc-editor.org/rfc/rfc6750',primary:true}],
    meta:{resourceType:'ServiceProviderConfig',location:scimRoot()+'/ServiceProviderConfig'},
  };
}

const extensionSchema = z.object({schema:z.string(),required:z.boolean()});
export const resourceTypeSchema = z.object({
  schemas:z.array(z.string()),id:z.string(),name:z.string(),description:z.string(),endpoint:z.string(),
  schema:z.string(),schemaExtensions:z.array(extensionSchema),meta,
});
export const resourceTypesSchema = listOutput(resourceTypeSchema);
export function resourceType(resource:Resource) {
  return {
    schemas:[schemas.resource],id:resource,name:resource,description:'Taskcup directory '+resource.toLowerCase(),
    endpoint:'/'+collection(resource),schema:resource==='User'?schemas.user:schemas.group,
    schemaExtensions:resource==='User'?[{schema:schemas.enterprise,required:false}]:[],
    meta:{resourceType:'ResourceType',location:scimRoot()+'/ResourceTypes/'+resource},
  };
}

const primitiveAttribute = z.object({
  name:z.string(),type:z.string(),multiValued:z.boolean(),required:z.boolean(),caseExact:z.boolean(),
  mutability:z.string(),returned:z.string(),uniqueness:z.string(),
});
const attributeShape = primitiveAttribute.extend({subAttributes:z.array(primitiveAttribute).optional()});
type Attribute = z.infer<typeof attributeShape>;
export const definitionSchema = z.object({schemas:z.array(z.string()),id:z.string(),name:z.string(),description:z.string(),
  attributes:z.array(attributeShape),meta});
export const definitionsSchema = listOutput(definitionSchema);
function attribute(name:string,overrides:Partial<Attribute>={}):Attribute {
  return {name,type:'string',multiValued:false,required:false,caseExact:false,mutability:'readWrite',
    returned:'default',uniqueness:'none',...overrides};
}
const fields = (names:string[])=>names.map(name=>attribute(name));
const common = [attribute('id',{required:true,caseExact:true,mutability:'readOnly',returned:'always',uniqueness:'server'}),
  attribute('externalId',{caseExact:true})];
const multi = (name:string,options:Partial<Attribute>={})=>attribute(name,{type:'complex',multiValued:true,
  subAttributes:[...fields(['value','type']),attribute('primary',{type:'boolean'})],...options});
const links = (name:string)=>multi(name,{subAttributes:[attribute('value',{caseExact:true}),
  attribute('$ref',{type:'reference'}),...fields(['type','display'])]});
const definitions:Record<string,{name:string;attributes:Attribute[]}> = {
  [schemas.user]:{name:'User',attributes:[
    ...common,attribute('userName',{required:true,uniqueness:'server'}),attribute('name',{type:'complex',subAttributes:
      fields(['formatted','familyName','givenName','middleName','honorificPrefix','honorificSuffix'])}),
    ...fields(['displayName','nickName','title','userType','preferredLanguage','locale','timezone']),
    attribute('active',{type:'boolean'}),multi('emails'),multi('phoneNumbers'),
    {...links('groups'),mutability:'readOnly'},
  ]},
  [schemas.group]:{name:'Group',attributes:[...common,attribute('displayName',{required:true}),links('members')]},
  [schemas.enterprise]:{name:'EnterpriseUser',attributes:[
    ...fields(['employeeNumber','costCenter','organization','division','department']),
    attribute('manager',{type:'complex',subAttributes:fields(['value','displayName'])}),
  ]},
};
export function schemaDefinition(id:string) {
  const entry = Object.hasOwn(definitions,id)?definitions[id]:undefined;
  if (!entry) return;
  return {schemas:[schemas.definition],id,name:entry.name,description:'Taskcup '+entry.name+' attributes',
    attributes:entry.attributes,meta:{resourceType:'Schema',location:scimRoot()+'/Schemas/'+id}};
}
export function schemasDocument() {
  return listDocument(Object.keys(definitions).map(id=>schemaDefinition(id)!));
}

// Always map persisted attributes to the same shapes used for mutation inputs.
export function userDraft(row:UserRecord) {
  const doc = userDocument(row);
  return {...userInput.parse(doc)};
}
export function groupDraft(row:GroupRecord,members:Related[]) {
  const doc = groupDocument(row,members);
  return {...groupInput.parse(doc)};
}
