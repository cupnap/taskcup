import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Database} from '../src/core';
import {withdrawalRows} from '../src/modules/peer-sync/project-environment-field-withdrawal';
import {closureFixture,optional,required} from './fixtures/project-field-closure';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('the values of a closed field leave in short portions, while the project goes on receiving changes',async t=>{
  const count=4_000;
  const f=await closureFixture(t,count,200);
  const removals:number[]=[];
  const transaction=Database.prototype.transaction;
  t.mock.method(Database.prototype,'transaction',async function(this:Database,...args:Parameters<typeof transaction>) {
    const [work,...rest]=args;
    return transaction.call(this,async tx=>{
      const before=Number((await tx.client.query('SELECT count(*) FROM customfield_values')).rows[0].count);
      const result=await work(tx);
      const removed=before-Number((await tx.client.query('SELECT count(*) FROM customfield_values')).rows[0].count);
      if (removed>0) removals.push(removed);
      return result;
    },...rest);
  });
  f.state.environment={fields:[{...optional,readable:false},required]};
  f.source.changeItems=[f.answer(1,{fields:{gross:15}},'Поставка задержана')];
  await f.wake();
  const seen=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{title:string;left:number;known:boolean|null}>(`SELECT (SELECT title FROM issues ORDER BY number LIMIT 1) AS title,
      (SELECT count(*)::int FROM customfield_values WHERE value='12.5') AS left,(SELECT bool_or(customfield_value_known(r.local_id,b.issue_id,s.project_id)) FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id
        JOIN peer_project_environment_refs r ON r.site_id=b.site_id AND r.remote_id='net' WHERE NOT EXISTS(SELECT FROM customfield_values v WHERE v.issue_id=b.issue_id AND v.field_id=r.local_id)) AS known`);
    return row!.title==='Поставка задержана' && row!.known!==null?row:undefined;
  },'the change did not arrive before the last portion',60_000);
  assert.ok(seen.left>0,'the change waited for the whole withdrawal');
  assert.equal(seen.known,false,'the rules of the project take the values that left for empty ones');
  await until(async()=>!(await f.db.pool.query("SELECT FROM customfield_values WHERE value='12.5' LIMIT 1")).rowCount||undefined,'values stayed',60_000);
  assert.ok(removals.length>=count/1000 && removals.every(size=>size<=1000),JSON.stringify(removals));
});

type Plan={'Node Type':string;'Relation Name'?:string;'Actual Rows':number;'Actual Loops':number;Plans?:Plan[]};
const flatten=(plan:Plan):Plan[]=>[plan,...(plan.Plans??[]).flatMap(flatten)];

test('a portion of 200,000 issues reads its own thousand, before and after ANALYZE, and from any point',async t=>{
  const f=await passFixture(t,new PassSource(0));
  const client=await f.db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL transaction_timeout='60s'");
    await client.query(`CREATE TEMP TABLE peer_sync_bindings(LIKE public.peer_sync_bindings INCLUDING INDEXES INCLUDING DEFAULTS);
      CREATE TEMP TABLE peer_project_environment_values(LIKE public.peer_project_environment_values INCLUDING INDEXES);
      INSERT INTO peer_sync_bindings(site_id,id,issue_id,remote_key,remote_id,initial,state)
        SELECT md5('site')::uuid,md5(n::text)::uuid,md5('issue-'||n)::uuid,'SHOP-'||n,n::text,'remote','synced' FROM generate_series(1,200000) n;
      INSERT INTO peer_project_environment_values SELECT id,'fields',jsonb_build_object('net',42) FROM peer_sync_bindings`);
    const site=(await client.query<{id:string}>("SELECT md5('site')::uuid AS id")).rows[0]!.id;
    for (const mode of ['before','after']) {
      if (mode==='after') await client.query('ANALYZE peer_sync_bindings; ANALYZE peer_project_environment_values');
      for (const after of ['','5','99']) {
        const explained=Object.assign(Object.create(client) as typeof client,{query:(sql:string,params?:unknown[])=>
          client.query((params?'EXPLAIN (ANALYZE, FORMAT JSON) ':'')+sql,params)});
        const [row]=await withdrawalRows(explained,site,after,1000) as unknown as {'QUERY PLAN':[{Plan:Plan}]}[];
        const nodes=flatten(row!['QUERY PLAN'][0].Plan);
        assert.equal(nodes[0]!['Actual Rows'],1000);
        for (const node of nodes) {
          assert.notEqual(node['Node Type'],'Seq Scan',mode+' ANALYZE, from "'+after+'": '+node['Relation Name']);
          assert.ok(node['Actual Rows']*node['Actual Loops']<=1000,mode+' '+node['Node Type']);
        }
      }
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
