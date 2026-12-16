import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from 'pg';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('a project of 20,000 issues is read and written in bounded pages without retaining completed pages',async t=>{
  const count=20_000,width=96;
  const source=new PassSource(count,width);
  const f=await passFixture(t,source);
  const query=Client.prototype.query;
  const memory:number[]=[];
  const transactions=new WeakMap<Client,{statements:Map<string,number>;inserts:number}>();
  let batches=0,largestRepeats=0;
  let repeated='';
  Client.prototype.query=function(this:Client,...args:unknown[]) {
    const [arg]=args as [string|{text:string}];
    const sql=(typeof arg==='string'?arg:arg.text)?.trim();
    if (sql?.startsWith('BEGIN'))transactions.set(this,{statements:new Map(),inserts:0});
    const tx=transactions.get(this);
    if(tx && sql) {
      if(sql==='COMMIT'||sql==='ROLLBACK') {
        if(sql==='COMMIT' && tx.inserts) {
          batches+=tx.inserts;
          for(const [statement,times] of tx.statements) if(times>largestRepeats) {
            largestRepeats=times;repeated=statement.slice(0,125);
          }
        }
        transactions.delete(this);
      } else {
        tx.statements.set(sql,(tx.statements.get(sql)??0)+1);
        if(/\bINSERT INTO issues\s*\(/u.test(sql))tx.inserts++;
      }
    }
    return Reflect.apply(query,this,args);
  } as typeof query;
  t.after(()=>{Client.prototype.query=query;});
  await f.start(()=>{
    source.calls.length=0;
    source.before=async(operation,cursor)=>{
      if(operation==='issues'&&Number(cursor)% (width*12)===0)memory.push(process.memoryUsage.rss());
    };
  });
  const result=await until(async()=>{
    const pass=await f.passRow();
    assert.ok(!pass||pass.state==='running','project pass stopped in '+pass?.state);
    return pass?.phase==='changes'&&!pass.lease?pass:undefined;
  },'the 20,000-issue import did not finish',300_000);
  const {rows:[saved]}=await f.db.pool.query(`SELECT count(*)::int AS pairs,count(DISTINCT b.issue_id)::int AS issues,
    count(DISTINCT b.remote_id)::int AS remote,max(i.number)::int AS maximum FROM peer_sync_bindings b
    JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1`,[result.site_id]);
  assert.deepEqual(saved,{pairs:count,issues:count,remote:count,maximum:count});
  assert.equal(source.calls.filter(call=>call.operation==='issues').length,Math.ceil(count/width));
  assert.ok(batches>=Math.ceil(count/width)&&batches<=Math.ceil(count/width)*2,'unexpected bulk INSERT count '+batches);
  assert.ok(largestRepeats<width/2,'row-dependent query executed '+largestRepeats+' times in one batch: '+repeated);
  assert.ok(memory.length>=12);
  const middle=memory.slice(4,9),last=memory.slice(-5);
  const growth=Math.max(...last)-Math.max(...middle);
  t.diagnostic('RSS samples after warm-up: '+memory.slice(4).map(n=>Math.round(n/1048576)).join(', ')+' MiB');
  assert.ok(growth<64*1048576,'retained RSS grew by '+Math.round(growth/1048576)+' MiB after warm-up');
});
