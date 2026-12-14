import {randomUUID} from 'node:crypto';
import type {Issue,IssueComment,PeerSyncConfigInput} from '@taskcup/shared';
import {issueFixture,response} from '../issues-fixture';
import {until} from './webhooks';

export type Instance=Awaited<ReturnType<typeof issueFixture>>;
type Binding={id:string;state:string;lastSyncedAt:string|null};
type Options={types:{id:string;hierarchyLevel:number}[];statuses:{id:string;category:string}[]};

export function gate() {
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}

export async function issue(instance:Instance,title:string) {
  const options=await response<Options>(await instance.request(instance.admin,instance.options),200);
  return response<Issue>(await instance.request(instance.member,instance.list,'POST',{
    typeId:options.types.find(type=>type.hierarchyLevel===0)!.id,title}),201);
}

// Pairs a project of one running Taskcup with a project of another running Taskcup through the public API.
export async function pair(local:Instance,remote:Instance,localIssue:Issue,remoteIssue:Issue,initial:'taskcup'|'remote'|'latest',
  options:Partial<Pick<PeerSyncConfigInput,'syncComments'|'syncWorklogs'|'syncAttachments'|'linkMappings'>>={},
  origin=new URL(remote.base).origin,
) {
  const {secret}=await response<{secret:string}>(await remote.request(remote.admin,'/profile/tokens','POST',{
    name:'Связь со вторым экземпляром',scopes:['write','read'],
  }),201);
  const {rows:[peer]}=await local.db.pool.query<{id:string}>(
    "INSERT INTO oauth_peers(name,origin,client_id,scopes) VALUES('Второй Taskcup',$1,$2,ARRAY['read','write']) RETURNING id",
    [origin,randomUUID()]);
  const sites='/projects/'+local.main.id+'/peer-sites';
  const site=await response<{id:string}>(await local.request(local.admin,sites,'POST',
    {provider:'taskcup',name:'Второй Taskcup',oauthPeerId:peer!.id}),201);
  const {rows:[account]}=await local.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Связь экземпляров',$1,true) RETURNING id",[randomUUID()+'@example.test']);
  await local.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[local.main.id,account!.id]);
  const [mine,theirs]=await Promise.all([local,remote].map(instance=>
    instance.request(instance.admin,instance.options).then(result=>response<Options>(result,200))));
  const path=sites+'/'+site.id+'/sync';
  await response(await local.request(local.admin,path,'PUT',{
    actorId:account!.id,version:0,enabled:true,syncComments:true,syncAttachments:false,remoteProjects:[remote.main.id],
    ...options,credential:{kind:'token',token:secret},
    statuses:mine!.statuses.map(status=>({localId:status.id,remoteId:theirs!.statuses.find(other=>other.category===status.category)!.id})),
  }),200);
  const bind=async (left:Issue,right:Issue,rule:typeof initial)=>{
    const binding=await response<Binding>(await local.request(local.admin,path+'/issues','POST',
      {issueKey:left.key,remoteKey:right.key,initial:rule}),201);
    const read=()=>local.request(local.admin,path+'/issues/'+binding.id).then(result=>response<Binding>(result,200));
    await until(async()=> (await read()).state==='synced'||undefined,'the pair with the second Taskcup did not synchronize',20_000);
    return {binding,read};
  };
  return {path,bind,remoteToken:secret,...await bind(localIssue,remoteIssue,initial)};
}

export async function wake(instance:Pick<Instance,'db'>) {
  await until(async()=>{
    const result=await instance.db.pool.query(`UPDATE peer_sync_bindings b SET sync_ready_at=now(),sync_revision=sync_revision+1
      FROM peer_sites s WHERE s.id=b.site_id AND s.sync_lease_id IS NULL`);
    return Boolean(result.rowCount)||undefined;
  },'the pair lease was not released',10_000);
}

export const comments=(instance:Instance,key:string)=>instance.request(instance.member,'/issues/'+key+'/comments')
  .then(result=>response<{items:IssueComment[]}>(result,200)).then(page=>page.items.map(item=>item.body).sort());
