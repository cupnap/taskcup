import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import type {TestContext} from 'node:test';
import {insertApiToken} from '../../src/modules/tokens';
import {issueFixture,response} from '../issues-fixture';
import {until,withWebhookEnv} from './webhooks';

export type Fixture=Awaited<ReturnType<typeof issueFixture>>;
export type Call={path:string;body:Record<string,unknown>};

export async function remote(t:TestContext,answer?:(path:string)=>[number,unknown]|undefined) {
  const state={healthy:true,credentials:{} as {apiToken?:string;sharedSecret?:string},calls:[] as Call[],lifecycle:[] as Call[]};
  const server=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') as Record<string,unknown>;
    if (req.url?.startsWith('/lifecycle/')) {
      state.lifecycle.push({path:req.url,body});
      if (body.apiToken || body.sharedSecret) state.credentials={...state.credentials,...body};
      res.writeHead(204).end();
      return;
    }
    state.calls.push({path:req.url!,body});
    const custom=answer?.(req.url!);
    if (custom) {res.writeHead(custom[0],{'content-type':'application/json'}).end(JSON.stringify(custom[1]));return;}
    res.writeHead(state.healthy?204:503).end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return {state,base:'http://127.0.0.1:'+address.port};
}

export async function settled(f:Fixture,id:string) {
  return until(async()=>{
    const job=await response<{status:string;errorCode:string|null}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
    return job.status==='pending'?undefined:job;
  },'operation '+id,20000);
}

export async function deploy(f:Fixture,manifest:Record<string,unknown>,extra:Record<string,unknown>={}) {
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest,consent:true,...extra}),202);
  const done=await settled(f,id);
  assert.equal(done.status,'done',done.errorCode??'');
}

export const bearer=(secret:string)=>({authorization:'Bearer '+secret,'content-type':'application/json'});

export async function apiToken(f:Fixture,scopes:Parameters<typeof insertApiToken>[3],owner=f.admin.id) {
  const secret='trk_'+randomBytes(32).toString('base64url');
  const {id}=await f.db.transaction(({client})=>insertApiToken(client,owner,'Терминал администратора',scopes,1,secret));
  return {id,secret};
}

export async function pluginFixture(t:TestContext,env:Record<string,string>={}) {
  withWebhookEnv(t,env);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  return f;
}

export function remoteManifest(baseUrl:string,key:string,extra:Record<string,unknown>={}) {
  return {schemaVersion:1,kind:'remote',key,name:'Учёт отгрузок',version:'1.0.0',author:'Склад',description:'Накладные',
    scopes:['read'],events:[],modules:[],baseUrl,...extra};
}
