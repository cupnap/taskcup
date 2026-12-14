import assert from 'node:assert/strict';
import test from 'node:test';
import type {Pool} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {AttachmentScanQueue} from '../src/modules/security-detect/scan-queue';
import {issueFixture} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables = ['security_detect_attachment_scans','security_detect_scan_owners'];
type PlanNode = {'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows':number;'Actual Loops':number;
  'Rows Removed by Filter'?:number;Plans?:PlanNode[]};

const active = (heads:'ready'|'leased') => [
  `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
    SELECT md5('active '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,50) p`,
  `INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,ready_at,status)
    SELECT gen_random_uuid(),md5('issue '||(g/3))::uuid,md5('active '||(1+g%50))::uuid,gen_random_uuid(),now()-interval '1 day',
      ${heads==='ready' ? `now()-(g%600)*interval '1 second'` : `now()+interval '2 minutes'+(g%600)*interval '1 second'`},'queued'
    FROM generate_series(1,200000) g`,
];
// Every project with an upload waits for a parser retry during an outage (GE2): its scans are queued, none is ready.
const deferred = `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
    SELECT md5('deferred '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,20000) p;
  INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,ready_at,status,extractor_failures)
    SELECT gen_random_uuid(),md5('deferred issue '||g)::uuid,md5('deferred '||(1+g%20000))::uuid,gen_random_uuid(),now()-interval '1 hour',
      now()+(60+g%240)*interval '1 second','queued',1+g%3
    FROM generate_series(1,40000) g`;
const many = `INSERT INTO security_detect_scan_owners(project_id,last_dispatch)
    SELECT md5('ready '||p)::uuid,nextval('security_detect_scan_dispatch') FROM generate_series(1,20000) p;
  INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at,ready_at,status)
    SELECT gen_random_uuid(),md5('ready issue '||g)::uuid,md5('ready '||(1+g%20000))::uuid,gen_random_uuid(),now()-interval '1 hour',
      now()-(g%3600)*interval '1 second','queued'
    FROM generate_series(1,40000) g`;
const shapes = [
  {name:'20k projects waiting for parser retries ahead of 50 ready ones with 200k queued',seed:[deferred,...active('ready')],claims:true},
  {name:'20k projects waiting for parser retries, 50 whose next scans are all leased',seed:[deferred,...active('leased')],claims:false},
  {name:'20k ready projects ahead of 50 with 200k queued',seed:[many,...active('ready')],claims:true},
];

function capture(pool:Pool) {
  const seen:{sql:string;params:unknown[]}[] = [];
  const original = pool.query.bind(pool);
  (pool as unknown as {query:unknown}).query = (sql:unknown,params?:unknown[]) => {
    if (typeof sql==='string' && sql.includes('next_owner AS MATERIALIZED')) seen.push({sql,params:params ?? []});
    return (original as (sql:unknown,params?:unknown)=>unknown)(sql,params);
  };
  return {seen,restore:()=>{ (pool as unknown as {query:unknown}).query = original; }};
}

const nodes = (node:PlanNode):PlanNode[] => [node,...(node.Plans ?? []).flatMap(nodes)];

async function plan(pool:Pool,sql:string,params:unknown[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {rows:[row]} = await client.query<{'QUERY PLAN':[{Plan:PlanNode}]}>('EXPLAIN (ANALYZE,FORMAT JSON,TIMING OFF) '+sql,params);
    return nodes(row!['QUERY PLAN'][0].Plan);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

// Plan shape only (no timings in review rounds): a claim reads a bounded number of owners and scans,
// however many projects wait for a retry or are ready.
for (const shape of shapes) for (const mode of perfStatsModes()) test(`M3 claim plan with ${shape.name} (${mode} statistics)`,async t=>{
  const f = await issueFixture(t);
  const queue = f.app.get(AttachmentScanQueue);
  await queue.onModuleDestroy();
  await disablePerfAutoAnalyze(f.db.pool,tables);
  for (const sql of shape.seed) await maintenanceTransaction(f.db.pool,client=>client.query(sql));
  await analyzePerfTables(f.db.pool,mode,tables);
  const captured = capture(f.db.pool);
  const claimed = await queue['claim']() as {attachment_id:string|null;project_id?:string}|undefined;
  captured.restore();
  if (shape.claims) assert.ok(claimed?.attachment_id,'a ready scan is claimed');
  else assert.equal(claimed,undefined,'nothing is ready');
  const {sql,params} = captured.seen[0]!;
  const steps = await plan(f.db.pool,sql,params);
  const summary = steps.map(step=>`${step['Node Type']}${step['Index Name'] ? ' '+step['Index Name'] : ''}${step['Relation Name'] ? ' on '+step['Relation Name'] : ''}`+
    ` rows=${step['Actual Rows']} loops=${step['Actual Loops']} removed=${step['Rows Removed by Filter'] ?? 0}`);
  t.diagnostic(summary.join(' | '));
  for (const step of steps) {
    const read = step['Actual Rows']*step['Actual Loops']+(step['Rows Removed by Filter'] ?? 0)*step['Actual Loops'];
    assert.ok(step['Actual Loops']<=60,`loops of ${step['Node Type']} ${step['Relation Name'] ?? ''}: ${step['Actual Loops']}`);
    if (step['Relation Name']) {
      assert.notEqual(step['Node Type'],'Seq Scan',`sequential scan of ${step['Relation Name']}`);
      assert.ok(read<=120,`${step['Relation Name']} rows read: ${read}`);
    }
  }
});
