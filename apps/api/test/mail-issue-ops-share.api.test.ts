import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {rejected, response} from './issues-fixture';

test('work item share sends a localized escaped message and only to a verified issue reader', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Согласовать отгрузку замороженной партии');
  const path = '/issues/'+issue.key+'/share';
  const mailbox = await f.recipient(f.viewer);
  await f.recipient(f.outsider);
  await f.db.pool.query(`INSERT INTO mail_verified_addresses(user_id,email)
    SELECT id,email FROM users WHERE id=ANY($1::uuid[])`, [[f.viewer.id,f.outsider.id]]);
  await mailbox.setPreferences(false);
  const recipientIds = [f.viewer.id];
  await rejected(await f.request(f.member,path,'POST',{recipientIds}),409,'MAIL_DISABLED');
  await f.configureSmtp();
  await rejected(await f.request(f.viewer,path,'POST',{recipientIds}),403,'FORBIDDEN');
  await rejected(await f.request(f.member,path,'POST',{recipientIds:[f.outsider.id]}),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path,'POST',{recipientIds:[f.member.id]}),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path,'POST',{recipientIds:['bad']}),400,'INVALID_INPUT');
  const people = await response<{items:{id:string;name:string}[]}>(
    await f.request(f.member,path+'/recipients?q=Переплётчик'),200);
  assert.deepEqual(people.items,[{id:f.viewer.id,name:'Единый Переплётчик'}]);
  const message = 'Проверь накладную <b>сегодня</b>';
  assert.deepEqual(await response(await f.request(f.member,path,'POST',{recipientIds,message}),202),{queued:1});
  let lastState = '';
  const delivered = await eventually(async () => {
    const {rows:[current]} = await f.db.pool.query<{state:string; status:string|null}>(
      'SELECT d.state,d.last_error AS status FROM mail_delivery d JOIN issue_ops_mail_shares s ON s.delivery_id=d.id WHERE d.issue_id=$1',
      [issue.id],
    );
    lastState = JSON.stringify(current);
    return current && ['sent','skipped','failed','uncertain'].includes(current.state) ? current : undefined;
  }, 'The work item share did not finish').catch((error: unknown) => {
    throw new Error('Share queue did not finish: ' + lastState, {cause:error});
  });
  assert.equal(delivered.state,'sent',JSON.stringify(delivered));
  const mail = await eventually(async () => (await readMailbox(mailbox)).find(item => item.text?.includes(message)),
    'The work item share did not arrive');
  assert.equal(mail.subject,'Work item shared with you: '+issue.key);
  assert.ok(mail.text?.includes('/browse/'+issue.key));
  assert.ok(String(mail.html).includes('&lt;b&gt;сегодня&lt;/b&gt;'));
  const {rows} = await f.db.pool.query("SELECT * FROM audit_entries WHERE action='issue-ops.share'");
  assert.ok(rows.length);
  assert.ok(!JSON.stringify(rows).includes(message) && !JSON.stringify(rows).includes(mailbox.email));
});

test('a queued work item share is skipped after recipient visibility is revoked during a provider outage', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Проверить схему доступа в шлюз 14');
  const path = '/issues/'+issue.key+'/share';
  const mailbox = await f.recipient(f.viewer);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)', [f.viewer.id,mailbox.email]);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  await response(await f.request(f.member,path,'POST',{recipientIds:[f.viewer.id],message:'Сверь список допущенных'}),202);
  const {rows:[job]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM mail_delivery WHERE issue_id=$1 AND user_id=$2',[issue.id,f.viewer.id]);
  assert.ok(job);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Доступ только диспетчерам',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows:[current]} = await f.db.pool.query<{state:string}>('SELECT state FROM mail_delivery WHERE id=$1',[job.id]);
    return current?.state==='skipped' || undefined;
  },'Revoked access must skip the share');
  assert.deepEqual(await readMailbox(mailbox),[]);
});

test('revoked write token cancels a queued share before SMTP receives its content', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Отделить очередь на срочные рейсы');
  const path = '/issues/'+issue.key+'/share';
  const mailbox = await f.recipient(f.viewer);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.viewer.id,mailbox.email]);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  const token = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',
    {name:'Оповещения о срочном рейсе',scopes:['write']}),201);
  await response(await fetch(f.base+path,{
    method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:JSON.stringify({recipientIds:[f.viewer.id],message:'Дежурный сверяет очередь'}),
  }),202);
  await response(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),204);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows:[job]} = await f.db.pool.query<{state:string}>(
      'SELECT d.state FROM mail_delivery d JOIN issue_ops_mail_shares s ON s.delivery_id=d.id WHERE d.issue_id=$1',[issue.id]);
    return job?.state==='skipped' || undefined;
  },'Revoking a credential must cancel pending shares');
  assert.deepEqual(await readMailbox(mailbox),[]);
});
