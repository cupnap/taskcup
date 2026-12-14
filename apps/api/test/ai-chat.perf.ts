import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AiChatRow,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables=['ai_chat_turns','ai_jobs'];
const p95=(samples:number[])=>samples.sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;

for (const mode of perfStatsModes()) test('chat history pages by credential across 500k turns ('+mode+')',async t=>{
  const f=await issueFixture(t);
  const token=await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Read private chat integration',scopes:['read'],
  }),201);
  const conversation=randomUUID();
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const credentials=JSON.stringify({tokenId:token.id});
  for (let batch=0;batch<10;batch++) {
    await f.db.pool.query(`WITH inserted AS (
      INSERT INTO ai_jobs(user_id,credential,feature,settings_version,month,status,expires_at)
      SELECT $1,CASE WHEN n<=60 THEN $2::jsonb ELSE '{}'::jsonb END,'chat',1,
        date_trunc('month',now())::date,'succeeded',now()+interval '30 days'
      FROM generate_series($4::int,$4+49999) n RETURNING id,user_id,credential
    ) INSERT INTO ai_chat_turns(id,owner_id,conversation_id,credential_token_id,created_at)
      SELECT id,user_id,$3,(credential->>'tokenId')::uuid,
        now()-CASE WHEN credential='{}' THEN interval '0 days' ELSE interval '1 day' END
      FROM inserted`,[f.member.id,credentials,conversation,batch*50000+1]);
  }
  await analyzePerfTables(f.db.pool,mode,tables);
  const url=f.base+'/ai/chat?limit=10';
  const headers={authorization:'Bearer '+token.secret};
  for (let run=1;run<=3;run++) {
    const elapsed:number[]=[];
    for (let i=0;i<15;i++) {
      const start=performance.now();
      const first=await response<Page<AiChatRow>>(await fetch(url,{headers}),200);
      if (i>=3) elapsed.push(performance.now()-start);
      assert.equal(first.items.length,10);
      assert.ok(first.nextCursor);
      const startNext=performance.now();
      const next=await response<Page<AiChatRow>>(await fetch(url+'&'+new URLSearchParams({cursor:first.nextCursor}),{headers}),200);
      if (i>=3) elapsed.push(performance.now()-startNext);
      assert.equal(next.items.length,10);
      assert.ok(next.items.every(nextTurn=>first.items.every(turn=>turn.id!==nextTurn.id)));
    }
    const time=p95(elapsed);
    t.diagnostic(mode+' run '+run+' chat history p95 '+time.toFixed(2)+' ms (500k turns)');
    assert.ok(time<100);
  }
});
