import assert from 'node:assert/strict';
import test from 'node:test';
import {AttachmentScanQueue} from '../src/modules/security-detect/scan-queue';
import {SecurityDetectRetention} from '../src/modules/security-detect/retention';
import {issueFixture} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables = ['security_detect_attachment_scans','security_detect_scan_owners'];

for (const mode of perfStatsModes()) test(`GQ1 dispatch on a 200k attachment backlog (${mode} statistics)`,async t=>{
  const f = await issueFixture(t);
  const queue = f.app.get(AttachmentScanQueue);
  await queue.onModuleDestroy();
  await disablePerfAutoAnalyze(f.db.pool,tables);
  await f.db.pool.query(`INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
    SELECT md5('dlp owner '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,80) p`);
  await f.db.pool.query(`INSERT INTO security_detect_attachment_scans
    (attachment_id,issue_id,project_id,source_id,source_at,ready_at,status,lease_until)
    SELECT gen_random_uuid(),md5('dlp issue '||(g/3))::uuid,md5('dlp owner '||(21+g%50))::uuid,
      gen_random_uuid(),now()-interval '1 day',now()+((g%91)-75)*interval '1 minute',
      CASE WHEN g%13=0 THEN 'scanned' ELSE 'queued' END,
      CASE WHEN g%17=0 THEN now()+interval '1 minute' END
    FROM generate_series(1,200000) g`);
  await analyzePerfTables(f.db.pool,mode,tables);

  for (let run=1;run<=3;run++) {
    const times:number[] = [];
    const owners = new Set<string>();
    for (let sample=0;sample<50;sample++) {
      const begin = performance.now();
      const claimed = await queue['claim']();
      times.push(performance.now()-begin);
      assert.ok(claimed);
      owners.add(claimed.project_id);
    }
    times.sort((a,b)=>a-b);
    const p95 = times[Math.ceil(times.length*0.95)-1]!;
    t.diagnostic(`GQ1 ${mode} run=${run} dispatch p95=${p95.toFixed(3)} ms`);
    assert.equal(owners.size,50,'each ready project takes one turn per round');
    assert.ok(p95<=2,`dispatch p95 was ${p95.toFixed(3)} ms`);
  }
});

type Shape = {name:string;seed:string[];owners:number};
// Projects whose scans finished long ago stay in the table until their owner is released; a large
// retroscan of one project sits next to small uploads elsewhere, some delayed by parser retries.
const shapes:Shape[] = [
  {name:'20k idle projects, 50 active with 200k queued',owners:50,seed:[
    `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
      SELECT md5('idle '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,20000) p`,
    `INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,status,reason,ready_at)
      SELECT gen_random_uuid(),md5('idle issue '||g)::uuid,md5('idle '||(1+g%20000))::uuid,gen_random_uuid(),now()-interval '2 days',
        CASE WHEN g%5=0 THEN 'unscanned' ELSE 'scanned' END,CASE WHEN g%5=0 THEN 'parseError' END,now()-interval '2 days'
      FROM generate_series(1,100000) g`,
    `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
      SELECT md5('active '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,50) p`,
    `INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,ready_at,status,lease_until)
      SELECT gen_random_uuid(),md5('issue '||(g/3))::uuid,md5('active '||(1+g%50))::uuid,gen_random_uuid(),now()-interval '1 day',
        now()+((g%91)-75)*interval '1 minute','queued',CASE WHEN g%17=0 THEN now()+interval '1 minute' END
      FROM generate_series(1,200000) g`,
  ]},
  {name:'one project with 199k queued, 49 small ones, 2k idle',owners:50,seed:[
    `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
      SELECT md5('idle '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,2000) p`,
    `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
      SELECT md5('active '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,50) p`,
    `INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,ready_at,status,lease_until,extractor_failures)
      SELECT gen_random_uuid(),md5('issue '||(g/3))::uuid,
        CASE WHEN g<=199000 THEN md5('active 1')::uuid ELSE md5('active '||(2+g%49))::uuid END,gen_random_uuid(),now()-interval '1 day',
        CASE WHEN g%7=0 THEN now()+interval '5 minutes' ELSE now()-(g%600)*interval '1 second' END,'queued',
        CASE WHEN g%17=0 THEN now()+interval '1 minute' END,CASE WHEN g%7=0 THEN 3 ELSE 0 END
      FROM generate_series(1,200000) g`,
  ]},
];

for (const shape of shapes) for (const mode of perfStatsModes()) test(`GQ1 dispatch with ${shape.name} (${mode} statistics)`,async t=>{
  const f = await issueFixture(t);
  const queue = f.app.get(AttachmentScanQueue);
  await queue.onModuleDestroy();
  await disablePerfAutoAnalyze(f.db.pool,tables);
  for (const sql of shape.seed) await f.db.pool.query(sql);
  const retention = f.app.get(SecurityDetectRetention);
  while (await retention.purge()>=1000) { /* release idle owners in portions */ }
  const {rows:[left]} = await f.db.pool.query<{owners:number}>('SELECT count(*)::int AS owners FROM security_detect_scan_owners');
  assert.equal(left?.owners,shape.owners,'only projects with queued scans keep a turn');
  await analyzePerfTables(f.db.pool,mode,tables);
  for (let run=1;run<=3;run++) {
    const times:number[] = [];
    for (let sample=0;sample<50;sample++) {
      const begin = performance.now();
      const claimed = await queue['claim']();
      times.push(performance.now()-begin);
      assert.ok(claimed);
    }
    times.sort((a,b)=>a-b);
    const p95 = times[Math.ceil(times.length*0.95)-1]!;
    t.diagnostic(`GQ1 ${shape.name} ${mode} run=${run} dispatch p95=${p95.toFixed(3)} ms`);
    assert.ok(p95<=2,`dispatch p95 was ${p95.toFixed(3)} ms`);
  }
});
