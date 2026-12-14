import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BulkTask} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('bulk notification preference suppresses in-app and queued mail while the SMTP sender waits', async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  const issue = await f.issue('Проверить пломбы на грузовых воротах');
  await eventually(async () => (await f.queue(issue.id)).find(job => job.count === 1),
    'Creation mail did not enter the queue');
  async function edit(title: string, notify: boolean) {
    const {id} = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
      selection:{issues:[issue.id]},
      operation:{kind:'edit',fields:{title}},
      notify,
    }),202);
    await eventually(async () => {
      const task = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/' + id),200);
      if (task.state === 'completed') {
        assert.equal(task.succeeded,1);
        return task;
      }
    },'Bulk edit did not finish while mail was held');
    return id;
  }
  const muted = await edit('Сверить номера пломб по журналу',false);
  const enabled = await edit('Запросить подпись дежурного координатора',true);
  const {rows:[writer]} = await f.db.pool.query<{xid:string}>(
    'SELECT writer_xid::text AS xid FROM bulk_task_items WHERE task_id=$1',[enabled],
  );
  const queued = await eventually(async () => {
    const {rows} = await f.db.pool.query<{kind:string; writerXid:string; bulkProjectId:string | null}>(
      `SELECT item->>'kind' AS kind,item->>'writerXid' AS "writerXid",d.bulk_project_id AS "bulkProjectId" FROM mail_delivery d
       CROSS JOIN LATERAL jsonb_array_elements(d.items) item WHERE d.issue_id=$1 AND d.user_id=$2`,
      [issue.id,f.member.id],
    );
    if (rows.some(row => row.kind === 'updated')) return rows;
  },'The enabled edit did not enter the mail queue');
  assert.deepEqual(queued.filter(row => row.kind === 'updated'),
    [{kind:'updated',writerXid:writer!.xid,bulkProjectId:f.main.id}]);
  await eventually(async () => {
    const result = await f.db.pool.query(
      `SELECT FROM outbox_consumers c JOIN outbox_events e ON e.type='bulk.completed' AND e.payload->>'taskId'=$1
       WHERE c.consumer='notifications.deliver' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[enabled],
    );
    return result.rowCount ? true : undefined;
  },'In-app notification consumer did not advance past both changes');
  const {rows:[notice]} = await f.db.pool.query<{n:number}>(
    `SELECT count(*)::int AS n FROM notification_changes c JOIN notifications n ON n.id=c.notification_id
     WHERE n.issue_id=$1 AND c.user_id=$2 AND EXISTS (
       SELECT FROM jsonb_array_elements(c.changes) item WHERE item->>'kind'='updated')`,[issue.id,f.member.id],
  );
  assert.equal(notice?.n,1);
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1 AND payload->>'notify'='false'",[muted],
  )).rowCount,1);
  assert.deepEqual(await readMailbox(inbox),[]);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await f.db.pool.query(
    "UPDATE mail_delivery SET available_at=statement_timestamp() WHERE issue_id=$1 AND user_id=$2 AND state='queued'",
    [issue.id,f.member.id],
  );
  await eventually(async () => {
    const jobs = (await f.queue(issue.id)).filter(job => job.user_id === f.member.id);
    return jobs.length > 0 && jobs.every(job => job.state === 'sent') ? jobs : undefined;
  },'The notifying change was not delivered after SMTP resumed');
  const messages = await readMailbox(inbox);
  assert.equal(messages.length,2);
  const update = messages.find(message=>message.text?.includes('Fields updated'));
  assert.ok(messages.some(message=>message.text?.includes('Issue created')));
  assert.match(update?.text??'',/Запросить подпись дежурного координатора/);
});
