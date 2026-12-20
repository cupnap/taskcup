import {z} from 'zod';
import {SourceFailure} from '../project-source';

// Parts of an answer GitHub left out: refused to this token, or not computed this time.
export type Unread='denied'|'failed';
const unreadShape=z.object({unread:z.custom<Unread>(value=>value==='denied' || value==='failed')}).strict();
type UnreadPart=z.output<typeof unreadShape>;
export type Readable<T>=T|UnreadPart|null|undefined;
export const resourceLimit='resource-limit',rateLimit='rate-limit';
const denials=new Set(['FORBIDDEN','NOT_FOUND','INSUFFICIENT_SCOPES']);

// https://docs.github.com/public/fpt/schema.docs.graphql: almost everything can be null, alone or with an error that names its path.
export const readable=<T extends z.ZodType>(shape:T)=>z.union([unreadShape,shape]).nullish();
export function markUnread(data:unknown,errors:readonly {type?:string;path?:(string|number)[]}[]) {
  for (const {type,path=[]} of errors) {
    let parent=data;
    for (const step of path) {
      if (parent===null || typeof parent!=='object' || !Object.hasOwn(parent,step)) break;
      const holder=parent as Record<string|number,unknown>;
      if (holder[step]===null) {
        holder[step]={unread:denials.has(type??'')?'denied':'failed'} satisfies UnreadPart;
        break;
      }
      parent=holder[step];
    }
  }
  return data;
}

export const isUnread=(value:unknown):value is UnreadPart=>unreadShape.safeParse(value).success;
export function split<T>(value:Readable<T>):{value:T;lost?:undefined}|{value?:undefined;lost:Unread} {
  if (value===null || value===undefined) return {lost:'failed'};
  return isUnread(value)?{lost:value.unread}:{value:value as T};
}
export function within<T,R>(value:Readable<T>,pick:(value:T)=>Readable<R>):Readable<R> {
  const part=split(value);
  return part.lost?{unread:part.lost}:pick(part.value!);
}
// What is missing inside a value: a part that can be null is marked itself, not the value that holds it.
export function lostWithin(value:unknown):Unread|undefined {
  if (isUnread(value)) return value.unread;
  if (value===null || typeof value!=='object') return;
  return Object.values(value).reduce<Unread|undefined>((lost,part)=>worse(lost,lostWithin(part)),undefined);
}
export const worse=(a:Unread|undefined,b:Unread|undefined):Unread|undefined=>a==='failed' || b==='failed'?'failed':a??b;

// What a query answers, or why nobody can tell: a refusal and a query that is too heavy are not an empty answer.
export async function attempt<T>(query:()=>Promise<Readable<T>>):Promise<Readable<T>> {
  try {return await query();}
  catch (error) {
    if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
    return {unread:error.detail===resourceLimit?'failed':'denied'};
  }
}

// https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api: a connection returns at most 100 nodes and says
// whether more follow. Its nodes, and every node among them, can be null.
export const pageInfo='pageInfo{hasNextPage endCursor}';
export const connectionShape=<T extends z.ZodType>(node:T)=>z.object({nodes:readable(z.array(readable(node))),
  pageInfo:z.object({hasNextPage:z.boolean(),endCursor:z.string().nullish()}).nullish()});
export type Connection<T>={nodes?:Readable<Readable<T>[]>;pageInfo?:{hasNextPage:boolean;endCursor?:string|null}|null};

// Every node of a connection whose first page is already read. The gap tells that some of them are missing.
export async function everyNode<T>(first:Readable<Connection<T>>,next:(after:string)=>Promise<Readable<Connection<T>>>):Promise<{nodes:T[];gap:Unread|undefined}> {
  const nodes:T[]=[],seen=new Set<string>();
  let gap:Unread|undefined,page=split(first);
  while (page.value) {
    const list=split(page.value.nodes);
    gap=worse(gap,list.lost);
    for (const row of list.value??[]) {
      const node=split(row);
      if (node.lost) gap=worse(gap,node.lost);
      else nodes.push(node.value);
    }
    const {hasNextPage,endCursor}=page.value.pageInfo??{};
    if (!hasNextPage) return {nodes,gap};
    if (!endCursor || seen.has(endCursor)) return {nodes,gap:'failed'};
    seen.add(endCursor);
    page=split(await attempt(()=>next(endCursor)));
  }
  return {nodes,gap:worse(gap,page.lost)};
}
