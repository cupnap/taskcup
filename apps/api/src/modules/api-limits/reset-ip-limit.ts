import 'reflect-metadata';
import {Database, EventBus} from '../../core';
import {appendAudit} from '../../core/audit';

async function resetIpLimit() {
  const db=new Database(new EventBus());
  try {
    const changed=await db.transaction(async ({client,publish})=>{
      const {rows:[saved]}=await client.query<{version:number}>(`
        UPDATE api_limit_policy SET settings=jsonb_set(settings,'{ip}','null'),version=version+1
        WHERE singleton AND settings->>'ip' IS NOT NULL RETURNING version`);
      if (!saved) return false;
      await appendAudit(client,null,{
        actorId:null,via:'system',credentialId:null,projectId:null,objectId:null,action:'api-limits.manage',
        ip:null,userAgent:'taskcup-cli',details:{method:'CLI',route:'reset-api-ip-limit'},
      });
      publish({type:'api-limits.changed',payload:{version:saved.version}});
      return true;
    });
    console.log(changed ? 'API IP limit reset' : 'API IP limit is already disabled');
  } finally {
    await db.onApplicationShutdown();
  }
}

void resetIpLimit().catch(()=>{
  console.error('API IP limit reset failed');
  process.exitCode=1;
});
