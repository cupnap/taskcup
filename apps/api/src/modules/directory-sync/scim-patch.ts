import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {taskcupRecord} from '@taskcup/shared';
import {patchMemberPredicate} from './scim-filter';
import {groupInput,invalid,patchInput,read,schemas,userInput,type Resource} from './scim-schemas';

type Attributes = Record<string,unknown>;
function object(input:unknown) {
  return read(taskcupRecord(z.string(),z.unknown()),input);
}
function options(resource:Resource) {
  return Object.keys(resource==='User'?userInput.shape:groupInput.shape).filter(key=>key!=='schemas');
}
function canonical(key:string,options:string[]) {
  return options.find(value=>value.toLowerCase()===key.toLowerCase());
}
function writable(key:string,options:string[]) {
  if (['id','schemas','meta','groups','password'].includes(key.toLowerCase()))
    throw invalid('mutability','The SCIM attribute is read-only');
  const name = canonical(key,options);
  if (!name) throw invalid('invalidPath','Unsupported SCIM attribute');
  return name;
}
const complex:Readonly<Record<string,string[]>> = {
  name:['formatted','familyName','givenName','middleName','honorificPrefix','honorificSuffix'],
  [schemas.enterprise]:['employeeNumber','costCenter','organization','division','department','manager'],
};
const multi:Readonly<Record<string,string[]>> = {
  members:['value','type','display','$ref'],emails:['value','type','primary'],phoneNumbers:['value','type','primary'],
};
const normalized = (value:unknown) => typeof value==='string'?value.toLowerCase():value;
function complexValues(value:unknown,keys:string[]) {
  return Object.fromEntries(Object.entries(object(value)).flatMap(([key,value])=>{
    const actual = canonical(key,keys);
    return actual ? [[actual,value]] : [];
  }));
}
function arrayValues(attribute:string,input:unknown,keys:string[]) {
  const values = read(z.array(z.unknown()).max(10000),Array.isArray(input)?input:[input]);
  return values.map(value=>{
    const result = complexValues(value,keys);
    if (attribute==='members') {
      delete result.display;
      delete result.$ref;
    }
    return result;
  });
}
function setSimple(target:Attributes,key:string,value:unknown,operation:string,parent?:string) {
  if (value===undefined && operation!=='remove') throw invalid('invalidValue','SCIM PATCH requires a value');
  if (operation==='remove') {
    if (['userName','displayName'].includes(key) && !parent)
      throw invalid('mutability','A required SCIM attribute cannot be removed');
    delete target[key];
    return;
  }
  const fields = Object.hasOwn(complex,key)?complex[key]:undefined;
  const children = Object.hasOwn(multi,key)?multi[key]:undefined;
  if (fields) {
    if (value===null) {
      delete target[key];
      return;
    }
    const prior = target[key] ? object(target[key]) : {};
    target[key] = {...prior,...complexValues(value,fields)};
    return;
  }
  if (children) {
    const next = arrayValues(key,value,children);
    if (operation==='add') {
      const prior = Array.isArray(target[key])?target[key] as Attributes[]:[];
      target[key] = [...prior,...next.filter(item=>!prior.some(old=>(key==='members'&&normalized(old.value)===normalized(item.value)) ||
        isDeepStrictEqual(old,item)))];
    } else target[key] = next;
    return;
  }
  target[key] = value;
}

function pathParts(resource:Resource,raw:string) {
  const core = resource==='User'?schemas.user:schemas.group;
  const prefix = raw.slice(0,core.length+1);
  const path = prefix.toLowerCase()===core.toLowerCase()+':'?raw.slice(prefix.length):raw;
  if (path.toLowerCase().startsWith(schemas.enterprise.toLowerCase()+':'))
    return {name:schemas.enterprise,sub:path.slice(schemas.enterprise.length+1)};
  if (path.toLowerCase()===schemas.enterprise.toLowerCase()) return {name:schemas.enterprise};
  const result = /^([a-z][a-z0-9_-]*)(?:\[((?:"(?:[^"\\]|\\.)*"|[^\]"])+)\])?(?:\.([a-z][a-z0-9_-]*))?$/i.exec(path);
  if (!result?.[1]) throw invalid('invalidPath','Invalid SCIM PATCH path');
  return {name:result[1],filter:result[2],sub:result[3]};
}

function setFiltered(target:Attributes,key:string,fields:string[],filter:string,sub:string|undefined,op:string,value:unknown) {
  const predicate = patchMemberPredicate(filter,fields);
  const items = Array.isArray(target[key])?target[key] as Attributes[]:[];
  const field = sub ? canonical(sub,fields) : undefined;
  if (sub && !field) throw invalid('invalidPath','Unsupported SCIM PATCH sub-attribute');
  if (key==='members' && field) throw invalid('mutability','Individual member fields cannot be changed');
  if (!items.some(predicate) && op!=='remove') throw invalid('noTarget','SCIM PATCH selected no values');
  if (!field) {
    if (op==='remove') target[key] = items.filter(item=>!predicate(item));
    else {
      const next = arrayValues(key,value,fields);
      target[key] = items.flatMap(item=>predicate(item)?next:[item]);
    }
    return;
  }
  target[key] = items.map(item=>{
    if (!predicate(item)) return item;
    const next = {...item};
    setSimple(next,field,value,op,key);
    return next;
  });
}

export function applyPatch(resource:Resource,current:Attributes,input:unknown) {
  const doc = read(patchInput,input,'invalidSyntax');
  const available = options(resource);
  const draft = Object.assign(Object.create(null) as Attributes,current);
  for (const op of doc.Operations) {
    if (!op.path) {
      if (op.op==='remove') throw invalid('noTarget','SCIM PATCH remove requires a path');
      for (const [key,value] of Object.entries(object(op.value)))
        setSimple(draft,writable(key,available),value,op.op,resource==='User'?'User':undefined);
      continue;
    }
    const {name,filter,sub} = pathParts(resource,op.path);
    const key = writable(name,available);
    if (filter !== undefined) {
      const fields = Object.hasOwn(multi,key)?multi[key]:undefined;
      if (!fields) throw invalid('invalidPath','SCIM PATCH filter requires a multi-valued attribute');
      setFiltered(draft,key,fields,filter,sub,op.op,op.value);
    } else if (sub) {
      const fields = Object.hasOwn(complex,key)?complex[key]:undefined;
      const field = fields && canonical(sub,fields);
      if (!field) throw invalid('invalidPath','Unsupported SCIM PATCH sub-attribute');
      const next = draft[key] ? {...object(draft[key])} : {};
      setSimple(next,field,op.value,op.op,key);
      draft[key] = next;
    } else {
      if (resource==='User' && key==='userName' && op.op==='remove') throw invalid('mutability','The SCIM userName is required');
      setSimple(draft,key,op.value,op.op,resource==='User'?'User':undefined);
    }
  }
  return draft;
}
