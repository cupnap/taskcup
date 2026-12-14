import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultMailPreferences,type Issue} from '@taskcup/shared';
import {messageId} from '../src/modules/mail/tokens';
import {response} from './issues-fixture';
import {readMailbox} from './fixtures/greenmail';
import {editBulk,holdSmtp,seedBulkIssues,waitForBulkMail} from './fixtures/mail-bulk';
import {eventually,mailFixture} from './fixtures/mail-test';

for (let run = 1; run <= 3; run++) {
  test('one SMTP summary for a 1,000-issue edit with the dispatcher running ('+run+'/3)',async t => {
    const f = await mailFixture(t);
    const count = 1000;
    const inbox = await f.recipient(f.member);
    await seedBulkIssues(f,count);
    await f.configureSmtp();
    const settings = (await f.db.pool.query(`
      SELECT p.timing,p.digest,s.retry_after FROM mail_preferences p CROSS JOIN mail_smtp s WHERE p.user_id=$1`,
    [f.member.id])).rows[0];
    assert.deepEqual(settings,{timing:'grouped',digest:'instant',retry_after:null});
    const taskId = await editBulk(f,count);
    await waitForBulkMail(f,count);
    const {rows:[event]} = await f.db.pool.query(
      "SELECT id FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[taskId]);
    assert.ok(event);
    await eventually(async()=> (await f.db.pool.query(`SELECT FROM outbox_consumers c JOIN outbox_events e ON e.id=$1
      WHERE c.consumer='mail.enqueue.bulk' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[event.id])).rowCount===1 || undefined,
    'bulk subscriber did not complete');
    const summaries = async () => (await f.db.pool.query<{id:string;state:string;count:number;unique:number}>(`
      SELECT d.id,d.state,jsonb_array_length(d.items) AS count,
        (SELECT count(DISTINCT item->>'issueId')::int FROM jsonb_array_elements(d.items) item) AS unique
      FROM mail_delivery d WHERE d.user_id=$1 AND d.bulk_project_id=$2
      ORDER BY d.completed_at,d.id`,[f.member.id,f.main.id])).rows;
    const rows = await eventually(async () => {
      const current = await summaries();
      if (current.some(row=>['failed','skipped','uncertain'].includes(row.state))) {
        assert.fail('Unexpected terminal state: '+JSON.stringify(current));
      }
      return current.length && current.every(row=>row.state==='sent') ? current : undefined;
    },'bulk mail did not finish SMTP delivery',60_000);
    const identifiers = new Set(rows.map(row=>messageId(row.id)));
    const messages = await eventually(async () => {
      const list = (await readMailbox(inbox)).filter(mail=>mail.messageId && identifiers.has(mail.messageId));
      return list.length >= rows.length ? list : undefined;
    },'GreenMail did not receive all delivery Message-IDs');
    const {rows:[coverage]} = await f.db.pool.query(`
      SELECT count(*)::int AS items,count(DISTINCT item->>'issueId')::int AS unique
      FROM mail_delivery d CROSS JOIN LATERAL jsonb_array_elements(d.items) item
      WHERE d.user_id=$1 AND d.bulk_project_id=$2`,[f.member.id,f.main.id]);
    t.diagnostic(JSON.stringify({run,updated:count,settings,received:messages.length,
      countsPerMessage:rows.map(row=>row.count),coverage}));
    assert.deepEqual(coverage,{items:count,unique:count});
    assert.equal(new Set(messages.map(mail=>mail.messageId)).size,rows.length);
    assert.equal(messages.length,1,'one operation should generate one summary for this recipient');
    const keys = new Set(messages[0]?.text?.match(/\bSHIP-\d+\b/g) ?? []);
    assert.equal(keys.size,count,'the delivered summary should mention every edited work item');
  });
}

test('one bulk summary spans projects while the daily recipient keeps both digest items',async t => {
  const f = await mailFixture(t);
  await f.recipient(f.member);
  await f.recipient(f.viewer,{...defaultMailPreferences,digest:'daily'});
  const second = await f.project('PACK');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member'),($1,$3,'viewer')",[second.id,f.member.id,f.viewer.id]);
  const firstIssue = await f.issue('Сверить накладную перед отгрузкой');
  const secondIssue = await response<Issue>(await f.request(f.admin,'/projects/'+second.id+'/issues','POST',{
    title:'Проверить пломбы на упаковке',assigneeId:f.member.id,
  }),201);
  const issueIds = [firstIssue.id,secondIssue.id].sort();
  await f.db.pool.query('INSERT INTO issue_watchers(issue_id,user_id) SELECT id,$2 FROM unnest($1::uuid[]) id',[issueIds,f.viewer.id]);
  await f.configureSmtp();
  await holdSmtp(f);
  const taskId = await editBulk(f,2,{issues:issueIds});
  const {rows:[event]} = await f.db.pool.query<{id:string}>(
    "SELECT id FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[taskId]);
  assert.ok(event);
  const instant = await eventually(async () => {
    const {rows} = await f.db.pool.query<{items:{issueId:string}[]}>(
      'SELECT items FROM mail_delivery WHERE notification_batch_id=$1 AND user_id=$2',[event.id,f.member.id]);
    return rows.reduce((total,row) => total+row.items.length,0)===2 ? rows : undefined;
  },'the instant recipient did not get both bulk edits');
  assert.equal(instant.length,1);
  assert.deepEqual(instant[0]?.items.map(item => item.issueId).sort(),issueIds);
  const {rows:daily} = await f.db.pool.query<{id:string}>(`
    SELECT item->>'issueId' AS id FROM mail_delivery d JOIN mail_digest_items m ON m.delivery_id=d.id
    JOIN mail_source_events r ON r.digest_id=m.source_id CROSS JOIN LATERAL jsonb_array_elements(r.digest_items) item
    WHERE d.user_id=$1 AND d.digest AND item->>'kind'='updated' ORDER BY id`,[f.viewer.id]);
  assert.deepEqual(daily.map(row => row.id),issueIds);
});
