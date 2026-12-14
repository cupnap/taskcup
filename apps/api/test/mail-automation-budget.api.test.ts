import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {AutomationRun,Page} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

async function setup(t:TestContext,limits:{run:number;project:number;rule:number}) {
  for(const [bucket,limit] of Object.entries(limits)){
    const key='AUTOMATION_MAIL_'+bucket.toUpperCase()+'_LIMIT';
    const old=process.env[key];
    process.env[key]=String(limit);
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  const f=await mailFixture(t);
  const inbox=await f.recipient(f.member);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  await f.configureSmtp();
  const path='/projects/'+f.main.id+'/automation/rules';
  const create=(...subjects:string[])=>f.request(f.admin,path,'POST',{
    name:'Складское уведомление',trigger:{kind:'manual'},notifyOnError:false,steps:subjects.map(subject=>({
      kind:'extension',name:'automation.email',config:{to:'assignee',subject,body:'Пломбы сверены'},
    })),
  }).then(r=>response<{id:string}>(r,201));
  const run=async(id:string)=>{
    const issue=await f.issue('Контейнер с деталями');
    const queued=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+id+'/run','POST',{}),202);
    return eventually(async()=>{
      const {items}=await response<Page<AutomationRun>>(await f.request(f.admin,path+'/'+id+'/runs'),200);
      return items.find(row=>row.id===queued.id && row.status!=='queued');
    },'automation mail run did not finish');
  };
  const received=async()=>(await readMailbox(inbox)).map(mail=>mail.subject).filter(subject=>subject?.startsWith('Поставка'));
  return {...f,create,run,received};
}

test('automation mail run cap persists across delivery and fails the next action in the audit journal',async t=>{
  const f=await setup(t,{run:1,project:20,rule:20});
  const rule=await f.create('Поставка: первое письмо','Поставка: лишнее письмо');
  const run=await f.run(rule.id);
  assert.deepEqual([run.status,run.code],['failed','AUTOMATION_MAIL_LIMIT']);
  assert.deepEqual(run.trace.map(step=>step.outcome),['completed','failed']);
  assert.deepEqual(await f.received(),['Поставка: первое письмо']);
});

test('daily mail caps apply across project rules and renew after the rolling window',async t=>{
  const f=await setup(t,{run:20,project:2,rule:1});
  const first=await f.create('Поставка А');
  const second=await f.create('Поставка Б');
  const third=await f.create('Поставка В');
  assert.equal((await f.run(first.id)).status,'success');
  assert.equal((await f.run(first.id)).code,'AUTOMATION_MAIL_LIMIT');
  assert.equal((await f.run(second.id)).status,'success');
  assert.equal((await f.run(third.id)).code,'AUTOMATION_MAIL_LIMIT');
  await f.db.pool.query("UPDATE automation_mail_reservations SET reserved_at=now()-interval '25 hours'");
  assert.equal((await f.run(third.id)).status,'success');
  assert.deepEqual((await f.received()).sort(),['Поставка А','Поставка Б','Поставка В']);
});
