import {createHash} from 'node:crypto';
import {canonicalJson,type Actor,type CustomFieldDefinition,type CustomFieldOption} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {CustomFieldContexts,CustomFieldDefinitions} from '../customfields';
import type {EnvironmentDestination} from './project-environment-write';
import type {SourceFieldValue} from './project-environment';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';

function optionKey(projectId:string,fieldId:string,parentId:string|undefined,remote:string) {
  const hex=createHash('sha256').update(JSON.stringify([projectId,fieldId,parentId,remote])).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),'5'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-');
}

export type OptionLabels=Record<string,{source:string;local:string}>;
type OptionSync={labels:OptionLabels;conflict:boolean};

function displayName(name:string,options:CustomFieldOption[],id:string,parentId:string|undefined) {
  const base=name.trim().slice(0,120).replace(/[\r\n\0\p{Cs}]/gu,' ');
  let display=base;
  for (let n=2;options.some(o=>o.id!==id && o.name===display && o.parentId===parentId);n++) {
    const suffix=' ('+n+')';
    display=base.slice(0,120-suffix.length)+suffix;
  }
  return display;
}

export function optionValue(field:CustomFieldDefinition,raw:SourceFieldValue,projectId:string,owned:boolean,sync?:OptionSync) {
  if (raw===null) return null;
  let parentId:string|undefined;
  const ids:string[]=[];
  for (const item of Array.isArray(raw)?raw:[raw]) {
    const name=typeof item==='string'?item:typeof item==='object' && 'name' in item?item.name:'';
    if (!name) return;
    const remote=typeof item==='object' && 'id' in item?item.id:name;
    const id=optionKey(projectId,field.id,parentId,remote);
    let opt=owned?field.options.find(o=>o.id===id):field.options.find(o=>o.name===name && o.parentId===parentId);
    if (sync && owned) {
      const known=sync.labels[id];
      if (known && (!opt || opt.name!==known.local && name!==known.source)) sync.conflict=true;
      else if (!opt && field.options.length<300) {
        const display=displayName(name,field.options,id,parentId);
        if (!display) return;
        opt={id,name:display,...parentId && {parentId}};
        field.options.push(opt);
        sync.labels[id]={source:name,local:display};
      } else if (opt && (!known || known.source!==name)) {
        if (known) opt.name=displayName(name,field.options,id,parentId);
        sync.labels[id]={source:name,local:opt.name};
      }
    }
    if (!opt) return;
    ids.push(opt.id);
    if (field.kind==='cascade') parentId=opt.id;
  }
  return field.kind==='select' || field.kind==='radio'?ids[0]:ids;
}

export async function expandOptions(tx:Transaction,actor:Actor,target:EnvironmentDestination,store:PeerSyncStore,
  field:CustomFieldDefinition,inputs:SourceFieldValue[],remote:string,labels:OptionLabels) {
  const owner=field.ownerProjectId;
  if (!await store.access.can(actor,owner?'customfields.manage':'customfields.global',owner?{projectId:owner}:{},tx.client,'write')) return;
  const next={...field,options:field.options.map(o=>({...o}))};
  const sync={labels:{...labels},conflict:false};
  for (const v of inputs) optionValue(next,v,target.projectId,true,sync);
  if (sync.conflict) await reportProblems(tx,target.siteId,[{id:remote,reason:'conflict'}]);
  if (canonicalJson(sync.labels)!==canonicalJson(labels)) await tx.client.query(`UPDATE peer_project_environment_refs
    SET baseline=jsonb_set(baseline,'{labels}',$3) WHERE site_id=$1 AND kind='field' AND remote_id=$2`,[target.siteId,remote,JSON.stringify(sync.labels)]);
  if (canonicalJson(next.options)===canonicalJson(field.options)) return;
  const definitions=new CustomFieldDefinitions(store.db,store.access);
  if (!owner || field.contextId) {
    // Choice labels come from visible issue values. Keep them inside this project's context.
    const contexts=new CustomFieldContexts(store.db,store.access,definitions);
    const context=await store.db.withEventSink({...tx,publish:()=>{}},()=>contexts.save(actor,owner,field.id,field.contextId?
      {options:next.options}:{name:target.projectKey,projectIds:[target.projectId],options:next.options},field.contextId??undefined));
    field.contextId=context.id;
  } else {
    await store.db.withEventSink({...tx,publish:()=>{}},()=>definitions.save(actor,owner,{options:next.options},field.id));
  }
  field.options=next.options;
}
