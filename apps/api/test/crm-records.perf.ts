import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {CrmImport,Page} from '@taskcup/shared';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues,perfProject,seedPortion} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const key='CRMLOAD';
const issueCount=200_000;
const tables=['crm_connections','crm_records','issues'];
const issues=perfIssues(key,issueCount);
const dataset={...issues,sources:[...issues.sources,__filename],async build(pool:Parameters<typeof issues.build>[0]) {
  await issues.build(pool);
  await disablePerfAutoAnalyze(pool,tables);
  const project=await perfProject(pool,key);
  const {rows:[level]}=await pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Проверка отдела безопасности',ARRAY['role:viewer']) RETURNING id`,
  [project.id]);
  await pool.query(`
    INSERT INTO crm_connections(project_id,name,provider,base_url,portal_id,status_map)
    VALUES($1,'Поддержка','zendesk','https://crm.example.test',NULL,'{"done":"solved"}'),
      ($1,'Поставщики','servicenow','https://crm.example.test',NULL,'{"done":"6"}'),
      ($1,'Клиенты','hubspot','https://crm.example.test','99999','{"done":"3"}')`,[project.id]);
  for (let start=1;start<=issueCount;start+=seedPortion) {
    const end=Math.min(start+seedPortion-1,issueCount);
    await pool.query(`UPDATE issues SET security_level_id=$4 WHERE project_id=$1 AND number BETWEEN $2 AND $3 AND number%10=0`,
      [project.id,start,end,level!.id]);
    // Completed imports span a year. Unfinished or failed imports stay inside the retention window.
    await pool.query(`
      INSERT INTO crm_records(connection_id,project_id,record_id,issue_id,created_at,delivery_revision,state)
      SELECT c.id,i.project_id,
        CASE WHEN c.provider='servicenow' THEN md5(i.number::text) ELSE (i.number+254701)::text END,
        CASE WHEN i.number%67<>0 THEN i.id END,
        statement_timestamp()-((i.number*677)%(CASE WHEN i.number%67=0 THEN 2419200 ELSE 31557600 END))*interval '1 second',1,
        CASE WHEN i.number%67<>0 THEN 'linked' WHEN i.number%2=0 THEN 'failed' ELSE 'pending' END
      FROM issues i CROSS JOIN crm_connections c WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND c.project_id=$1
        AND (c.provider<>'hubspot' OR i.number%2=0)`,[project.id,start,end]);
  }
}};

async function p95<T>(call:()=>Promise<T>) {
  const values:number[]=[];
  for (let sample=0;sample<25;sample++) {
    const start=performance.now();
    await call();
    if (sample>=5) values.push(performance.now()-start);
  }
  return values.sort((a,b)=>a-b)[18]!;
}

for (const mode of perfStatsModes()) {
  test('CRM history paginates 500,000 import records and 200,000 issues ('+mode+')',async t=>{
    for (let run=1;run<=3;run++) await t.test('run '+run,async sample=>{
      const {db,base,close}=await createTestServer(undefined,dataset);
      sample.after(close);
      const project=await perfProject(db.pool,key);
      assert.equal(project.lastNumber,issueCount);
      assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM crm_records WHERE project_id=$1',[project.id])).rows[0]?.n,500_000);
      await analyzePerfTables(db.pool,mode,tables);
      const token=randomBytes(32).toString('hex');
      await db.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')`,
        [project.ownerId,tokenHash(token)]);
      const headers={cookie:sessionCookie+'='+token};
      const imports=base+'/projects/'+project.id+'/crm/imports';
      const first=await response<Page<CrmImport>>(await fetch(imports+'?limit=50',{headers}),200);
      assert.equal(first.items.length,50);
      assert.ok(first.nextCursor);
      assert.ok(first.items.every(row=>!row.issueKey||Number(row.issueKey.split('-')[1])%10!==0));
      const next=await p95(async()=>{
        const data=await response<Page<CrmImport>>(await fetch(imports+'?limit=50&cursor='+encodeURIComponent(first.nextCursor!),{headers}),200);
        assert.equal(data.items.length,50);
        assert.ok(data.items.every(row=>!first.items.some(item=>item.id===row.id)));
      });
      const item=first.items.find(row=>row.issueKey)!;
      const detail=await p95(async()=>{
        const data=await response<CrmImport>(await fetch(imports+'/'+item.id,{headers}),200);
        assert.equal(data.issueKey,item.issueKey);
      });
      const disconnectStart=performance.now();
      await response(await fetch(base+'/projects/'+project.id+'/crm/connections/'+item.connectionId+'?version=1',{
        method:'DELETE',headers:{...headers,origin:'http://taskcup.test','x-taskcup-request':'1'},
      }),204);
      const disconnect=performance.now()-disconnectStart;
      await response(await fetch(imports+'/'+item.id,{headers}),404);
      assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM crm_records WHERE project_id=$1',[project.id])).rows[0]?.n,500_000);
      sample.diagnostic(`500,000 records · cursor page ${next.toFixed(1)} ms · record ${detail.toFixed(1)} ms p95 · disconnect ${disconnect.toFixed(1)} ms`);
      assert.ok(next<300&&detail<100);
    });
  });
}
