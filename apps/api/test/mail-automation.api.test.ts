import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('verified owner receives a failed rule once after SMTP recovery, ownership and address changes suppress stale mail',async t=>{
  const f=await mailFixture(t);
  const inbox=await f.recipient(f.admin);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  const rules='/projects/'+f.main.id+'/automation/rules';
  async function trigger(){
    const rule=await response<{id:string}>(await f.request(f.admin,rules,'POST',{name:'Внутреннее название маршрута',
      trigger:{kind:'manual'},steps:[{kind:'transition',statusId:randomUUID()}]}),201);
    const issue=await f.issue('Личные сведения заказчика');
    const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{inputs:{}}),202);
    const notice=await eventually(async()=>(await f.db.pool.query<{id:string;state:string}>(
      'SELECT id,state FROM mail_delivery WHERE notice_reference=$1',[run.id])).rows[0],'failure was not queued');
    assert.equal(notice.state,'queued');
    return {rule,notice};
  }
  const oldAddress=await trigger();
  await f.db.pool.query('UPDATE mail_verified_addresses SET verified_at=clock_timestamp() WHERE user_id=$1',[f.admin.id]);
  const changed=await trigger();
  await f.db.pool.query('UPDATE automation_rules SET owner_id=$2 WHERE id=$1',[changed.rule.id,f.member.id]);
  const current=await trigger();
  await f.configureSmtp();
  await eventually(async()=>{
    const {rows}=await f.db.pool.query<{id:string;state:string}>('SELECT id,state FROM mail_delivery WHERE id=ANY($1)',
      [[changed.notice.id,oldAddress.notice.id,current.notice.id]]);
    return rows.every(r=>r.state===(r.id===current.notice.id?'sent':'skipped')) || undefined;
  },'mail delivery states did not settle');
  const messages=(await readMailbox(inbox)).filter(m=>m.subject==='Taskcup automation failed');
  assert.equal(messages.length,1);
  assert.doesNotMatch(messages[0]!.text||'',/Личные сведения|Внутреннее название/);
});

test('customized automation email is durable, escapes unsafe markup and suppresses a disabled queued rule',async t=>{
  const f=await mailFixture(t);
  const memberInbox=await f.recipient(f.member);
  const outsiderInbox=await f.recipient(f.outsider);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1)',
    [[f.member.id,f.outsider.id]]);
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Доставка итогов проверки',trigger:{kind:'manual'},steps:[{kind:'extension',name:'automation.email',
    config:{to:'assignee,'+f.outsider.id,subject:'Результат: {{issue.summary}}',format:'html',
      body:'<p><strong>Заказ принят</strong><img src="https://pixel.example.test/" /><script>steal()</script></p>'}}]};
  async function createAndStart(title:string) {
    const rule=await response<{id:string;version:number}>(await f.request(f.admin,path,'POST',input),201);
    const issue=await f.issue(title);
    const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
    await eventually(async()=>(await f.db.pool.query("SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state='waiting_mail'",[run.id])).rowCount||undefined,
      'custom email was not queued');
    return {rule,run};
  }
  const disabled=await createAndStart('Просроченное уведомление');
  await response(await f.request(f.admin,path+'/'+disabled.rule.id,'PUT',{...input,enabled:false,version:disabled.rule.version}),200);
  const current=await createAndStart('Обновлённый маршрут');
  await f.configureSmtp();
  await eventually(async()=>(await f.db.pool.query("SELECT FROM automation_runs WHERE id=$1 AND status='success'",[current.run.id])).rowCount||undefined,
    'custom email did not complete after SMTP recovered');
  const messages=(await readMailbox(memberInbox)).filter(mail=>mail.subject?.startsWith('Результат:'));
  assert.equal(messages.length,1);
  assert.equal(messages[0]!.subject,'Результат: Обновлённый маршрут');
  assert.match(messages[0]!.html||'',/<strong>Заказ принят<\/strong>/);
  assert.doesNotMatch(messages[0]!.html||'',/pixel|steal/);
  assert.equal((await readMailbox(outsiderInbox)).length,0);
});
