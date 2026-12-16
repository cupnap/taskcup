import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Issues} from '../src/modules/issues';
import {issueFixture} from './issues-fixture';

test('bulk creation preserves sparse source numbers and original dates, then reserves the next local number',async t=>{
  const {db,app,main,admin}=await issueFixture(t);
  const items=[217,3].map(number=>({id:randomUUID(),body:{title:'Поставка '+number},source:{
    number,created:'2021-10-12T08:13:00.000Z',updated:'2022-01-03T08:13:00.000Z',authorId:admin.id,
  }}));
  await db.transaction(tx=>app.get(Issues).createImportBatch(tx,{id:admin.id,sessionId:'',sysadmin:false},main.id,items));
  const result=await db.pool.query('SELECT number,created_at,updated_at FROM issues WHERE project_id=$1 ORDER BY number',[main.id]);
  assert.deepEqual(result.rows.map(row=>row.number),[3,217]);
  assert.equal(result.rows[0].created_at.toISOString(),items[0]!.source.created);
  assert.equal(result.rows[0].updated_at.toISOString(),items[0]!.source.updated);
  assert.equal((await db.pool.query('SELECT last_number FROM issue_counters WHERE project_id=$1',[main.id])).rows[0].last_number,217);
});
