import type {TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncStatus} from '@taskcup/shared';
import {response} from '../issues-fixture';
import {passFixture,type PassSource} from './project-sync-pass';
import {until} from './webhooks';

// Transfers the project with the given source people mapped to the administrator, the one person with access to it.
export async function assigneeWriterFixture(t:TestContext,source:PassSource,people:string[],fields?:Record<string,string>) {
  const f=await passFixture(t,source);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:Object.fromEntries(people.map(id=>[id,f.admin.id])),...fields&&{fields}};
  const started=await response<ProjectSyncStatus>(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping}),200);
  await f.idle();
  const projectId=started.pass!.projectId;
  const values=async()=>(await f.db.pool.query<{number:number;name:string;value:unknown}>(`SELECT i.number,d.name,v.value FROM customfield_values v
    JOIN customfield_definitions d ON d.id=v.field_id JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 ORDER BY i.number,d.name`,[projectId]))
    .rows.map(row=>[row.number,row.name,row.value]);
  const reports=()=>f.db.pool.query<{id:string;reason:string;names:string[]|null}>(`SELECT remote_id AS id,reason,lost_values AS names
    FROM peer_project_reports ORDER BY remote_id,reason`).then(result=>result.rows);
  const named=async()=>(await reports()).filter(row=>row.reason==='other-assignees').map(row=>[row.id,row.names]);
  const reasons=async(id:string)=>(await reports()).filter(row=>row.id===id && row.reason!=='missing-priority').map(row=>row.reason);
  async function eventually(check:()=>Promise<void>) {
    let failure:unknown;
    await until(async()=>{
      try {await check();return true;}
      catch (error) {failure=error;return undefined;}
    },'state did not settle',10_000).catch(()=>{throw failure;});
  }
  return {...f,values,named,reasons,eventually};
}
