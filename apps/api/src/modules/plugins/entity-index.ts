import {Buffer} from 'node:buffer';
import type {PluginEntityDefinition,PluginEntityQuery} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError} from '../../core';

export const invalidEntityValue=()=>new ApiError(400,'PLUGIN_ENTITY_VALUE','Entity attributes and index keys must match the manifest');
export type AttributeType=PluginEntityDefinition['attributes'][string];

export function validEntityValue(value:unknown,type:AttributeType) {
  switch (type) {
    case 'any': return true;
    case 'string': return typeof value==='string';
    case 'integer': return typeof value==='number' && Number.isSafeInteger(value);
    case 'float': return typeof value==='number' && Number.isFinite(value);
    case 'boolean': return typeof value==='boolean';
  }
}

function exactKey(value:unknown,type:AttributeType) {
  if (!validEntityValue(value,type)) throw invalidEntityValue();
  if (typeof value==='string') {
    if (value.length>256 || /[\0\p{Cs}]/u.test(value)) throw invalidEntityValue();
    return Buffer.from(value);
  }
  if (typeof value==='boolean') return Buffer.from([Number(value)]);
  if (typeof value!=='number') throw invalidEntityValue();
  // IEEE 754 in network byte order, biased so bytewise order equals numeric order.
  const part=Buffer.alloc(8);
  part.writeDoubleBE(value===0?0:value);
  if (value<0) {
    for (let i=0;i<part.length;i++) part[i]=part[i]!^255;
  } else part[0]=part[0]!^128;
  return part;
}

export async function insertEntityIndexes(client:PoolClient,id:string,schema:PluginEntityDefinition,
  records:readonly {key:string;value:Record<string,unknown>}[]) {
  const values:unknown[]=[id,schema.key];
  const inserts:string[]=[];
  for (const {key,value} of records) {
    for (const index of schema.indexes) {
      if (index.fields.some(field=>!Object.hasOwn(value,field))) continue;
      const entries=index.fields.map(field=>value[field]);
      const sortable=index.fields.map((field,i)=>exactKey(entries[i],schema.attributes[field]!));
      const legacy=entries.map(value=>String(value));
      if (legacy.reduce((bytes,part)=>bytes+Buffer.byteLength(part),0)>1024) throw invalidEntityValue();
      const params=[index.key,legacy,key,sortable].map(part=>'$'+values.push(part));
      inserts.push('($1,$2,'+params.join(',')+')');
    }
  }
  if (inserts.length) await client.query(`INSERT INTO plugin_entity_indexes
    (installation_id,entity,index_name,indexed_values,key,sort_values) VALUES ${inserts.join(',')}`,values);
}

function afterExact(prefix:Buffer[]) {
  // NUL is excluded from strings. Appending it advances past all rows whose
  // next component exactly equals the bound without excluding its extensions.
  return [...prefix.slice(0,-1),Buffer.concat([prefix.at(-1)!,Buffer.from([0])])];
}

function afterPrefix(bytes:Buffer) {
  const end=Buffer.from(bytes);
  for (let i=end.length-1;i>=0;i--) {
    if (end[i]===255) continue;
    end[i]=end[i]!+1;
    return end.subarray(0,i+1);
  }
}

export function entityIndexBounds(index:PluginEntityDefinition['indexes'][number],schema:PluginEntityDefinition,
  {matches,where}:Pick<PluginEntityQuery,'matches'|'where'>) {
  const fields=index.fields;
  if (matches.length>fields.length || (matches.length===fields.length && where)) throw invalidEntityValue();
  const prefix=matches.map((value,i)=>exactKey(value,schema.attributes[fields[i]!]!));
  const bounds:{exact?:Buffer[];lower?:Buffer[];upper?:Buffer[]}={};
  if (matches.length===fields.length) return {exact:prefix};
  if (prefix.length) {
    bounds.lower=prefix;
    bounds.upper=afterExact(prefix);
  }
  if (!where) return bounds;
  const type=schema.attributes[fields[matches.length]!]!;
  const bound=(value:unknown)=>[...prefix,exactKey(value,type)];
  switch (where.operator) {
    case 'eq': {
      bounds.lower=bound(where.value);
      bounds.upper=afterExact(bounds.lower);
      break;
    }
    case 'gt': bounds.lower=afterExact(bound(where.value)); break;
    case 'gte': bounds.lower=bound(where.value); break;
    case 'lt': bounds.upper=bound(where.value); break;
    case 'lte': bounds.upper=afterExact(bound(where.value)); break;
    case 'between': {
      bounds.lower=bound(where.lower);
      const upper=bound(where.upper);
      if (Buffer.compare(bounds.lower.at(-1)!,upper.at(-1)!)>0) throw invalidEntityValue();
      bounds.upper=afterExact(upper);
      break;
    }
    case 'beginsWith': {
      if (type!=='string') throw invalidEntityValue();
      const start=exactKey(where.value,type);
      if (start.length) {
        const end=afterPrefix(start);
        bounds.lower=[...prefix,start];
        if (end) bounds.upper=[...prefix,end];
      }
      break;
    }
  }
  return bounds;
}
