import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {issueFixture,response} from './issues-fixture';
import type {DirectorySnapshot} from '../src/modules/directory-sync/snapshot';

export const person = (n:number,active=true)=>({externalId:'u'+n,email:'u'+n+'@corp.test',name:'Сотрудник '+n,active});

type Run = {id:string;status:string;reason:string|null;deactivated:number;attempt:number;conflicts:number;created:number;updated:number};

export async function pullFixture(t:TestContext,max:number) {
  const {createApp} = await import('../src/bootstrap');
  const {DirectoryTransport} = await import('../src/modules/directory-sync/worker');
  let effect:()=>DirectorySnapshot|Promise<DirectorySnapshot> = ()=>({users:[],groups:[]});
  const f = await issueFixture(t,async()=>{
    const app = await createApp();
    app.get(DirectoryTransport).read = async()=>effect();
    return app;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',{
    provider:'crowd',name:'Каталог '+randomUUID().slice(0,8),enabled:true,intervalMinutes:1440,maxDeactivationPercent:max,
    config:{url:'https://crowd.example.test',application:'taskcup',nested:true},secret:'private-connector-secret',
  }),201);
  const source = '/directory-sync/sources/'+id;
  async function enqueue(snapshot:DirectorySnapshot|(()=>DirectorySnapshot|Promise<DirectorySnapshot>)) {
    effect = typeof snapshot==='function'?snapshot:()=>snapshot;
    return (await response<{id:string}>(await f.request(f.admin,source+'/sync','POST'),202)).id;
  }
  async function runState(runId:string) {
    const {rows:[row]} = await f.db.pool.query<Run>('SELECT * FROM directory_sync_runs WHERE id=$1',[runId]);
    assert.ok(row);
    const {id,status,reason,deactivated,attempt,conflicts,created,updated} = row;
    return {id,status,reason,deactivated,attempt,conflicts,created,updated};
  }
  async function waitRun(runId:string,limitMs=8000) {
    const started = performance.now();
    for (;;) {
      const row = await runState(runId);
      if (!['queued','running'].includes(row.status) || (row.status==='queued' && row.reason))
        return {...row,ms:Math.round(performance.now()-started)};
      if (performance.now()-started>limitMs) return {...row,ms:Math.round(performance.now()-started),timeout:true};
      await wait(40);
    }
  }
  async function sync(snapshot:DirectorySnapshot,limitMs=8000) {
    return waitRun(await enqueue(snapshot),limitMs);
  }
  return {...f,sync,source,sourceId:id,enqueue,waitRun,runState};
}
