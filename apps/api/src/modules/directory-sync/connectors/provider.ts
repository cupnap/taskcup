import {emailSchema,nameSchema} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError} from '../../../core';
import type {OutboundResponse} from '../../../core/outbound';
import type {DirectorySnapshot} from './index';

export const maxDirectoryRows = 50_000;
export const maxDirectoryGroups = 10_000;
export const maxDirectoryMemberships = 500_000;
export const maxDirectoryPages = 1_000;

export const invalidSnapshot = () => new ApiError(502,'DIRECTORY_UPSTREAM_INVALID','Directory provider did not return a complete snapshot');
export const directoryAuthenticationFailed = () => new ApiError(502,'DIRECTORY_UPSTREAM_AUTH','Directory provider rejected the connection');
export const externalId = z.string().min(1).max(512).refine(value=>!value.includes('\0'));
export const directoryName = nameSchema.refine(value=>!value.includes('\0'));

export function providerValue<S extends z.ZodTypeAny>(schema:S,value:unknown):z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw invalidSnapshot();
  return result.data;
}

export function providerJson(response:OutboundResponse):unknown {
  if (response.status!==200) throw invalidSnapshot();
  try { return JSON.parse(response.body.toString('utf8')); }
  catch { throw invalidSnapshot(); }
}

export function directoryUser(id:string,email:string,name:string,active:boolean):DirectorySnapshot['users'][number] {
  return {externalId:providerValue(externalId,id),email:providerValue(emailSchema,email),
    name:providerValue(directoryName,name || email),active};
}

export function endpoint(base:string,path:string,params?:Record<string,string>) {
  const url = new URL(base);
  if (url.protocol!=='https:' || url.username || url.password)
    throw new ApiError(400,'DIRECTORY_ENDPOINT','Directory HTTP connections require HTTPS');
  url.pathname = url.pathname.replace(/\/$/,'')+'/'+path;
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

export async function mapDirectoryRows<T,R>(rows:readonly T[],map:(item:T)=>Promise<R>) {
  const result:R[] = [];
  for (let index=0;index<rows.length;index+=8) result.push(...await Promise.all(rows.slice(index,index+8).map(map)));
  return result;
}

export function indexDirectoryRows<T>(rows:readonly T[],key:(item:T)=>string) {
  const result = new Map<string,T>();
  for (const row of rows) {
    const id = key(row);
    if (result.has(id)) throw invalidSnapshot();
    result.set(id,row);
  }
  return result;
}

export function validateSnapshot(snapshot:DirectorySnapshot) {
  if (snapshot.users.length>maxDirectoryRows || snapshot.groups.length>maxDirectoryGroups ||
    snapshot.groups.reduce((count,group)=>count+group.members.length,0)>maxDirectoryMemberships)
    throw invalidSnapshot();
  indexDirectoryRows(snapshot.users,item=>item.externalId);
  indexDirectoryRows(snapshot.groups,item=>item.externalId);
  return snapshot;
}
