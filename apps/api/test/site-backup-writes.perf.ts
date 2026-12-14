import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessionCookie, tokenHash } from '../src/core';
import { SecretKeys } from '../src/modules/secrets';
import { captureSiteBackup } from '../tools/site-backup/archive';
import { createTestServer } from './harness';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, perfStatsModes } from './perf-stats';

const count = 200000;
function p95(values:number[]) {
  return values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]!;
}

for (const mode of perfStatsModes()) test('real site backup preserves issue edit p95 on 200,000 issues ('+mode+')',
{timeout:480000},async t=>{
  const fixture = await createTestServer(undefined,perfIssues('BKPW',count));
  const root = await mkdtemp(join(tmpdir(),'taskcup-backup-perf-'));
  try {
    const {db,base} = fixture;
    await analyzePerfTables(db.pool,mode,['issues']);
    const project = await perfProject(db.pool,'BKPW');
    assert.equal(project.lastNumber,count);
    const verifier = process.env.SITE_BACKUP_VERIFY_DATABASE_URL;
    assert.ok(verifier,'The isolated backup verifier is required');
    const session = randomBytes(32).toString('hex');
    await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '2 hours')",
      [project.ownerId,tokenHash(session)]);
    const headers = {cookie:sessionCookie+'='+session,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
    let number = 0;
    const edit = async () => {
      const key = project.key+'-'+(1+(number++*7919)%count);
      const start = performance.now();
      const res = await fetch(base+'/issues/'+key,{
        method:'PATCH',headers,body:JSON.stringify({title:'Сверка остатков склада · '+number}),
      });
      if (res.status!==200) assert.fail('HTTP '+res.status+' '+await res.text());
      await res.arrayBuffer();
      return performance.now()-start;
    };
    for (let warmup=0;warmup<10;warmup++) await edit();
    const files = join(root,'files');
    await mkdir(files);
    const context = {live:process.env.DATABASE_URL!,verifier,attachmentRoot:files,workRoot:join(root,'work'),keys:new SecretKeys()};
    for (let run=1;run<=3;run++) {
      const started = performance.now();
      let done = false;
      let failure:unknown;
      let bytes = 0;
      const backup = captureSiteBackup(context,'native',join(root,'run-'+run+'.tar.gz'))
        .then(size=>{bytes=size;},(error:unknown)=>{failure=error;}).finally(()=>{done=true;});
      const during:number[] = [];
      try {
        while (!done) during.push(await edit());
      } finally {
        await backup;
      }
      assert.ifError(failure);
      assert.ok(bytes>0);
      assert.ok(during.length>=20,'Too few edits overlapped the backup');
      const tail = p95(during);
      t.diagnostic(`${mode} run ${run} · ${during.length} writes · backup ${((performance.now()-started)/1000).toFixed(2)} s · p95 ${tail.toFixed(2)} ms`);
      assert.ok(tail<300,'Issue write p95 must remain under 300 ms');
    }
  } finally {
    await rm(root,{recursive:true,force:true});
    await fixture.close();
  }
});
