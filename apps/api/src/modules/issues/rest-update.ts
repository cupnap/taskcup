import {taskcupPipeline, taskcupUnion,idSchema,type Actor,type IssuePatch} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,notFound,parse,type Transaction} from '../../core';
import {restIssueRef} from '../../core/rest-api';
import {restEntityRef,restExternalIds,resolveProjectRestIds} from '../../core/rest-ids';
import type {IssueActivity} from './activity';
import type {IssueLinks} from './links';
import type {FoundIssue,IssueReader} from './reader';
import {restCollectionResource,restCollections,type restIssueEditBody} from './rest-fields';
import type {Issues} from './service';

type Input = z.output<typeof restIssueEditBody>;
type Operations = NonNullable<Input['update']>[string];
type Target = {id:string;projectId:string};
const idObject = z.object({id:restEntityRef}).strict();
const account = taskcupPipeline(taskcupUnion([idSchema,taskcupPipeline(z.object({accountId:idSchema}).strict().transform(({accountId})=>accountId))]).transform(id=>id.toLowerCase()));
const label = z.string().trim().min(1).max(64).regex(/^[^\0\p{Cs}]*$/u);
const collectionFields = new Map<string,string>([['labels','labels'],...Object.entries(restCollections)]);
const linkType = z.object({name:z.string().trim().min(1).max(120).regex(/^[^\0]*$/).optional(),id:idSchema.optional()}).strict()
  .refine(({name,id})=>Boolean(name)!==Boolean(id),'Choose one link type');
const linkPeer = taskcupUnion([idObject,z.object({key:restIssueRef}).strict()]);
const link = z.object({type:linkType,outwardIssue:linkPeer.optional(),inwardIssue:linkPeer.optional()}).strict()
  .refine(({outwardIssue,inwardIssue})=>Boolean(outwardIssue)!==Boolean(inwardIssue),'Choose one linked issue');
const linkId = taskcupUnion([restEntityRef,taskcupPipeline(idObject.transform(({id})=>id))]);

export function partitionIssueUpdate(input:Input) {
  const fields = {...input.fields};
  const ordinary:NonNullable<Input['update']> = {};
  const collections = new Map<string,Operations>();
  let watchers:Operations|undefined, links:Operations|undefined;
  for (const [field,ops] of Object.entries(input.update ?? {})) {
    if (Object.hasOwn(fields,field)) throw new ApiError(400,'INVALID_INPUT','Each issue field must have one source of updates');
    if (field==='watchers') watchers = ops;
    else if (field==='issuelinks') links = ops;
    else if (collectionFields.has(field)) collections.set(collectionFields.get(field)!,ops);
    else Object.defineProperty(ordinary,field,{value:ops,enumerable:true});
  }
  return {ordinary:{fields,update:ordinary},collections,watchers,links};
}

type CollectionAction =
  | {kind:'set';values:string[]}
  | {kind:'add'|'remove';value:string}
  | {kind:'edit';from:string;to:string};

function collectionActions(ops:Operations,schema:z.ZodType<string>):CollectionAction[] {
  return ops.map(op=>{
    if ('set' in op) return {kind:'set',values:parse(schema.array().max(100),op.set)};
    if ('add' in op) return {kind:'add',value:parse(schema,op.add)};
    if ('remove' in op) return {kind:'remove',value:parse(schema,op.remove)};
    const {from,to} = parse(z.object({from:schema,to:schema}).strict(),'edit' in op ? op.edit : undefined);
    return {kind:'edit',from,to};
  });
}

function applyCollection(current:string[],ops:CollectionAction[],id:(value:string)=>string = value=>value) {
  let next = current;
  for (const op of ops) {
    switch (op.kind) {
      case 'set': next = op.values.map(id); break;
      case 'add': next = [...next,id(op.value)]; break;
      case 'remove': next = next.filter(value=>value!==id(op.value)); break;
      case 'edit': next = next.map(value=>value===id(op.from) ? id(op.to) : value); break;
    }
  }
  return [...new Set(next)];
}

export async function restLockedFields(tx:Transaction,actor:Actor,issue:FoundIssue,issues:Issues,
  collections:Map<string,Operations>,description:boolean) {
  const patch:Pick<IssuePatch,'labels'|'extensions'|'descriptionVersion'> = {};
  if (description) patch.descriptionVersion = issue.descriptionVersion;
  const labels = collections.get('labels');
  if (labels) patch.labels = applyCollection(issue.labels,collectionActions(labels,label));
  const keys = [...collections.keys()].filter(field=>field!=='labels');
  const values = await issues.readExtensionValues(tx,actor,issue,new Set(keys));
  for (const field of keys) {
    const current = values[field] as (string|{id:string})[]|undefined;
    const existing = current?.map(value=>typeof value==='string' ? value : value.id) ?? [];
    const ops = collectionActions(collections.get(field)!,taskcupPipeline(idObject.transform(({id})=>id)));
    const refs = ops.flatMap(op=>op.kind==='set' ? op.values : op.kind==='edit' ? [op.from,op.to] : [op.value]);
    const ids = await resolveProjectRestIds(tx.client,restCollectionResource(field),issue.projectId,refs);
    const resolve = (value:string) => ids.get(value)!;
    patch.extensions = {...patch.extensions,[field]:applyCollection(existing,ops,resolve)};
  }
  return patch;
}

export async function restWatcherUpdate(tx:Transaction,actor:Actor,target:Target,activity:IssueActivity,ops:Operations) {
  const before = await activity.managedWatchers(tx,actor,target);
  const values = applyCollection(before,collectionActions(ops,account));
  await activity.changeWatchers(tx,actor,target,{mode:'replace',values});
}

export async function restLinkUpdate(tx:Transaction,actor:Actor,issue:FoundIssue,reader:IssueReader,links:IssueLinks,ops:Operations) {
  const current = await links.editableLinks(tx,actor,issue);
  const desired = new Map(current.map(item=>[item.id,{type:item.type,key:item.issue.key}]));
  const external = ops.some(op=>'remove' in op || 'edit' in op)
    ? await restExternalIds(tx.client,'issue_links',current.map(({id})=>id)) : new Map<string,string>();
  const internal = new Map([...external].map(([id,ref])=>[ref,id]));
  const decode = async (raw:unknown) => {
    const data = parse(link,raw);
    const peer = (data.outwardIssue ?? data.inwardIssue)!;
    const ref = 'id' in peer ? peer.id : peer.key;
    const id = await reader.restReference(ref,tx.client);
    const other = await reader.find(actor,id,tx.client);
    const type = await links.restType(tx,data.type,!!data.inwardIssue);
    return {type,key:other.key};
  };
  const add = (value:{type:string;key:string}) => {
    if (![...desired.values()].some(item=>item.type===value.type && item.key===value.key))
      desired.set('new:'+value.type+':'+value.key,value);
  };
  for (const op of ops) {
    if ('add' in op) add(await decode(op.add));
    else if ('set' in op) {
      desired.clear();
      for (const value of parse(link.array().max(100),op.set)) add(await decode(value));
    } else if ('remove' in op || 'edit' in op) {
      const editing = 'edit' in op ? parse(z.object({id:linkId,value:link}).strict(),op.edit) : undefined;
      const ref = parse(linkId,editing?.id ?? ('remove' in op ? op.remove : undefined));
      if (!desired.delete(internal.get(ref) ?? ref)) throw notFound();
      if (editing) add(await decode(editing.value));
    }
  }
  const pair = (value:{type:string;key:string}) => value.type+':'+value.key;
  const kept = new Set([...desired.values()].map(pair));
  const old = new Set(current.map(item=>pair({type:item.type,key:item.issue.key})));
  for (const item of current) {
    if (!kept.has(pair({type:item.type,key:item.issue.key}))) await links.remove(actor,issue.key,item.id);
  }
  for (const value of desired.values()) {
    if (!old.has(pair(value))) await links.create(actor,issue.key,{type:value.type,targetKey:value.key});
  }
}
