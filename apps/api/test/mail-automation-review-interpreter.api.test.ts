import assert from 'node:assert/strict';
import test from 'node:test';
import {eventually,mailFixture} from './fixtures/mail-test';
import {readMailbox} from './fixtures/greenmail';
import {response} from './issues-fixture';

test('custom email sends after the rule deletes its trigger, only to authorized recipients',async t=>{
  const f=await mailFixture(t);
  const member=await f.recipient(f.member);
  const viewer=await f.recipient(f.viewer);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1)',
    [[f.member.id,f.viewer.id]]);
  await f.configureSmtp();
  const issue=await f.issue('Чертёж передан в архив');
  await f.db.pool.query(`WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Конструкторский отдел',$2) RETURNING id)
    UPDATE issues SET security_level_id=(SELECT id FROM level) WHERE id=$3`,
  [f.main.id,['user:'+f.admin.id,'user:'+f.member.id],issue.id]);
  const concealed=await f.request(f.viewer,'/issues/'+issue.key);
  const missing=await f.request(f.viewer,'/issues/SHIP-999999');
  assert.equal(concealed.status,404);
  assert.deepEqual(await concealed.json(),await missing.json());
  const rule=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Сообщить об удалении',trigger:{kind:'manual'},steps:[
      {kind:'extension',name:'automation.delete-issue',config:{}},
      {kind:'extension',name:'automation.email',config:{to:f.member.id+','+f.viewer.id,
        subject:'Удалена заявка',body:'Ключ заявки {{triggerIssue.key}}'}},
    ],
  }),201);
  const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  const result=await eventually(async()=>(await f.db.pool.query<{status:string;code:string|null}>(
    "SELECT status,code FROM automation_runs WHERE id=$1 AND status<>'queued'",[run.id])).rows[0],'email run did not complete');
  assert.deepEqual(result,{status:'success',code:null});
  const messages=(await readMailbox(member)).filter(message=>message.subject==='Удалена заявка');
  assert.equal(messages.length,1);
  const [message]=messages;
  assert.match(message?.text??'',new RegExp(issue.key));
  assert.equal((await readMailbox(viewer)).filter(message=>message.subject==='Удалена заявка').length,0);
});
