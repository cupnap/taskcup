import assert from 'node:assert/strict';
import type {BulkSelection,BulkTask} from '@taskcup/shared';
import {response} from '../issues-fixture';
import {eventually,type mailFixture} from './mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;

export const holdSmtp = (f:Fixture) => f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");

export async function seedBulkIssues(f:Fixture,count:number) {
  const first = await f.issue('Сверить исходную накладную');
  const {rows:[row]} = await f.db.pool.query<{number:number}>('SELECT number FROM issues WHERE id=$1',[first.id]);
  const last = row!.number+count-1;
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id)
    SELECT project_id,n,type_id,status_id,priority_id,'Накладная склада № '||n,author_id,assignee_id
    FROM issues CROSS JOIN generate_series($2::int,$3::int) n WHERE id=$1`,[first.id,row!.number+1,last]);
  await f.db.pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[f.main.id,last]);
}

export async function editBulk(f:Fixture,count:number,selection:BulkSelection={tql:'project = SHIP'}) {
  const {id} = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
    selection,
    operation:{kind:'edit',fields:{title:'Проверить подпись дежурного координатора'}},notify:true,
  }),202);
  try {
    await eventually(async () => {
      const {rows:[task]} = await f.db.pool.query<Pick<BulkTask,'state'>>('SELECT state FROM bulk_tasks WHERE id=$1',[id]);
      return task && task.state !== 'queued' && task.state !== 'running' ? task.state : undefined;
    },'bulk edit did not finish',180_000);
  } catch (error) {
    const {rows:[progress]} = await f.db.pool.query('SELECT state,processed,total,attempts FROM bulk_tasks WHERE id=$1',[id]);
    throw new Error('Bulk edit did not finish: '+JSON.stringify(progress),{cause:error});
  }
  const task = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/'+id),200);
  assert.equal(task.state,'completed');
  assert.equal(task.succeeded,count);
  return id;
}

export async function waitForBulkMail(f:Fixture,count:number) {
  let total = 0;
  try {
    await eventually(async () => {
      const {rows:[row]} = await f.db.pool.query<{total:number}>(`SELECT coalesce(sum(jsonb_array_length(items)),0)::int AS total
        FROM mail_delivery WHERE user_id=$1 AND bulk_project_id=$2 AND items @> '[{"kind":"updated"}]'`,[f.member.id,f.main.id]);
      total = row?.total ?? 0;
      return total===count || undefined;
    },'bulk edit did not enqueue notifications',60_000);
  } catch (error) {
    throw new Error(`Observed ${total} bulk notifications when expecting ${count}`,{cause:error});
  }
}
