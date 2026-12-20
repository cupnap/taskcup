import {z} from 'zod';
import {SourceFailure} from '../project-source';
import {entityId,pageSize,type YouTrackClient} from './youtrack-http';

// https://www.jetbrains.com/help/youtrack/devportal/api-concept-pagination.html: a list without $top holds 42 entries, and
// a list nested in an entity takes no $top. One that ends exactly at a page limit may have more entries, so it is read as its own list.
const defaultTop=42;
export const maybeCut=(rows:unknown):rows is unknown[]=>Array.isArray(rows) && (rows.length===defaultTop || rows.length===pageSize);

export async function unlessUnavailable<T>(read:()=>Promise<T>,fallback:T) {
  try {return await read();}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return fallback;
    throw error;
  }
}

export async function wholeList(client:YouTrackClient,rows:unknown,path:string,fields:string) {
  return maybeCut(rows)?unlessUnavailable(()=>client.all(path,fields,z.unknown()),rows):rows;
}

const linkRows=z.array(z.looseObject({id:entityId.optional(),issues:z.unknown()}));
export type NestedLists=Partial<Record<'tags'|'attachments'|'customFields'|'links',string>>;
export const linkedFields='id,idReadable';

// Whether reading the issue whole takes requests of its own.
export function needsWholeLists(raw:unknown,lists:NestedLists) {
  const row=z.looseObject({id:entityId}).safeParse(raw).data;
  return Boolean(row && (Object.keys(lists).some(name=>maybeCut(row[name])) ||
    lists.links && linkRows.safeParse(row.links).data?.some(link=>maybeCut(link.issues))));
}

// Lists of an issue by the fields the caller asked for.
export async function wholeIssue(client:YouTrackClient,raw:unknown,lists:NestedLists):Promise<unknown> {
  const row=z.looseObject({id:entityId}).safeParse(raw).data;
  if (!row) return raw;
  const path='issues/'+encodeURIComponent(row.id)+'/';
  const whole:Record<string,unknown>={...row};
  for (const [name,fields] of Object.entries(lists)) whole[name]=await wholeList(client,row[name],path+name,fields);
  const links=lists.links?linkRows.safeParse(whole.links).data:undefined;
  if (links?.some(link=>maybeCut(link.issues))) {
    const read:unknown[]=[];
    for (const link of links) read.push(link.id?{...link,issues:await wholeList(client,link.issues,path+'links/'+encodeURIComponent(link.id)+'/issues',linkedFields)}:link);
    whole.links=read;
  }
  return whole;
}
