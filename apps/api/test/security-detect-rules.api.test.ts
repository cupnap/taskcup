import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuditEntry,DetectionRule,Issue,Page} from '@taskcup/shared';
import {classifyText,timedOut} from '../src/modules/security-detect/classify';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {alertsOf,detectionSettings,feed,pauseConsumer,securityAdmin} from './fixtures/security-detect';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const route = '/admin/security-detect/rules';
const contentEvents = ['issue.created','issue.commented'];

test('GR3 create, winning edit and delete each write a content-free audit entry',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const input = {name:'Гриф отдела снабжения',pattern:'КЛЮЧ-[0-9]{4}',keywords:['Код складского терминала'],
    severity:'high',action:'alert',enabled:true};
  const rule = await response<DetectionRule>(await f.request(f.admin,route,'POST',input),201);
  const path = route+'/'+rule.id;
  const updates = await Promise.all([
    f.request(f.admin,path,'PUT',{...input,version:rule.version,name:'Гриф терминала'}),
    f.request(f.admin,path,'PUT',{...input,version:rule.version,name:'Гриф заявки'}),
  ]);
  assert.deepEqual(updates.map(update=>update.status).sort(),[200,409]);
  await response(await f.request(f.admin,path,'DELETE'),204);
  await response(await f.request(f.admin,path,'DELETE'),404);

  const {items} = await response<Page<AuditEntry>>(await f.request(f.admin,'/admin/audit?action=security-detect.manage'),200);
  assert.deepEqual(items.map(entry=>({id:entry.objectId,actor:entry.actorId,location:entry.details.route,
    method:entry.details.method,area:entry.area,outcome:entry.outcome,name:entry.objectName})).sort((a,b)=>a.method.localeCompare(b.method)),
  ['DELETE','POST','PUT'].map(method=>({id:rule.id,actor:f.admin.id,location:route+(method==='POST' ? '' : '/:ruleId'),
    method,area:'security',outcome:'success',name:null})));
  const serialized = JSON.stringify(items);
  for (const value of [input.name,input.pattern,...input.keywords]) assert.ok(!serialized.includes(value));
});

test('GR4 rules after the first 200 apply when classifying live issue content',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await f.db.pool.query(`INSERT INTO security_detect_rules(id,name,keywords,severity,action)
    SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'Терминал '||n,
      ARRAY['номер склада W-'||n],'low','alert' FROM generate_series(1,205) n`);
  const fileNumberRule = await response<DetectionRule>(await f.request(f.admin,route,'POST',{
    name:'Внутренний номер ведомости',pattern:'XF-[0-9]{5}',keywords:[],severity:'high',action:'alert',enabled:true,
  }),201);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Приёмка по ведомости XF-30751'}),201);
    await feed(f,paused.mark,contentEvents,f.app.get(SecurityDetectionWorker));
    const alert = (await alertsOf(f,'dlp')).find(item=>item.issueId===issue.id);
    assert.deepEqual(alert?.evidence.ruleIds,[fileNumberRule.id]);
    assert.equal(alert?.severity,'high');
  } finally { paused.release(); }
});

test('GR4 a notification rule after 55 matching alert-only rules still notifies once',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  await detectionSettings(f,{recipientIds:[f.admin.id]});
  await f.db.pool.query(`INSERT INTO security_detect_rules(id,name,keywords,severity,action)
    SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'Гриф терминала '||n,
      ARRAY['реестр поставок W-'||n],'low','alert' FROM generate_series(1,55) n`);
  const recipientRule = await response<DetectionRule>(await f.request(f.admin,route,'POST',{
    name:'Обязательное извещение по номеру ведомости',pattern:'XF-[0-9]{5}',keywords:[],severity:'low',action:'notify',enabled:true,
  }),201);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    const list = Array.from({length:55},(_,i)=>'Реестр поставок W-'+(i+1)).join('\n');
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка складов',description:list}),201);
    const worker = f.app.get(SecurityDetectionWorker);
    await feed(f,paused.mark,contentEvents,worker);
    const [alert] = await alertsOf(f,'dlp');
    assert.ok(alert);
    assert.equal(alert.issueId,issue.id);
    assert.equal(alert.evidence.ruleIds?.length,50);
    await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Добавьте ведомость XF-30751'}),201);
    await feed(f,paused.mark,contentEvents,worker);
    const {rows:[stored]} = await f.db.pool.query<{rule_ids:string[]}>(
      'SELECT rule_ids FROM security_detect_alerts WHERE id=$1',[alert.id]);
    assert.ok(stored);
    assert.equal(stored.rule_ids.length,56);
    assert.ok(stored.rule_ids.includes(recipientRule.id));
    const notice = await until(async()=>{
      const {rows:[count]} = await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM mail_delivery
        WHERE notice_template='security-detect.alert' AND notice_reference=$1 AND user_id=$2`,[alert.id,f.admin.id]);
      return count?.n || undefined;
    },'quiet alert was sent after the notification rule matched');
    assert.equal(notice,1);
    assert.equal((await alertsOf(f,'dlp'))[0]?.evidence.count,2);
  } finally { paused.release(); }
});

test('2 administrator DLP rules: unsafe patterns are refused on save, matches alert with the rule level and action',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const rule = (body:Record<string,unknown>) => ({name:'Кодовое имя',pattern:null,keywords:[],severity:'high',action:'notify',enabled:true,...body});
  for (const [pattern,code] of [['(a+)+$','DLP_RULE_UNSAFE'],['(\\w+)\\s\\1','DLP_RULE_UNSAFE'],['(?x) a b','DLP_RULE_UNSAFE'],
    ['([a-z','DLP_RULE_INVALID']] as const) {
    const refused = await response<{error:{code:string;message:string}}>(await f.request(f.admin,route,'POST',rule({pattern})),400);
    assert.equal(refused.error.code,code,pattern);
  }
  await response(await f.request(f.admin,route,'POST',rule({pattern:null,keywords:[]})),400);
  for (const invalid of [{name:'A\0B'},{pattern:'A\0B'},{keywords:['A\0B']}])
    await response(await f.request(f.admin,route,'POST',rule({pattern:'сейф',...invalid})),400);
  await response(await f.request(f.admin,route,'POST',{name:''}),400);
  await response(await f.request(f.member,route,'POST',rule({pattern:'феникс'})),403);
  const project = await response<DetectionRule>(await f.request(f.admin,route,'POST',rule({pattern:'проект[- ]?феникс'})),201);
  const secret = await response<DetectionRule>(await f.request(f.admin,route,'POST',rule({
    name:'Гриф',keywords:['Совершенно секретно'],severity:'medium',action:'alert',
  })),201);
  const listed = await response<Page<DetectionRule>>(await f.request(f.admin,route),200);
  assert.deepEqual(listed.items.map(item=>item.name),['Гриф','Кодовое имя']);
  await response(await f.request(f.admin,route+'/'+project.id,'PUT',{...rule({pattern:'проект[- ]?феникс'}),version:9}),409);
  await response(await f.request(f.admin,route+'/'+crypto.randomUUID(),'PUT',{...rule({pattern:'x'}),version:1}),404);
  await response(await f.request(f.admin,route+'/нет','DELETE'),400);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  let codename:Issue, stamped:Issue;
  try {
    codename = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Запуск ПРОЕКТ​ФЕНИКС в марте'}),201);
    stamped = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласование'}),201);
    await response(await f.request(f.admin,'/issues/'+stamped.key+'/comments','POST',{body:'Гриф: совершенно СЕКРЕТНО'}),201);
    await response(await f.request(f.member,f.list,'POST',{title:'Фениксов проект без совпадения'}),201);
    await feed(f,paused.mark,contentEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const found = await alertsOf(f,'dlp');
  const first = found.find(alert=>alert.issueId===codename.id);
  const second = found.find(alert=>alert.issueId===stamped.id);
  assert.equal(found.length,2);
  assert.deepEqual([first?.severity,first?.evidence.ruleIds,first?.evidence.classifications],['high',[project.id],[]]);
  assert.deepEqual([second?.severity,second?.evidence.ruleIds],['medium',[secret.id]]);
  assert.ok(second?.commentId);
  await response(await f.request(f.admin,route+'/'+secret.id,'DELETE'),204);
  await response(await f.request(f.admin,route+'/'+secret.id,'DELETE'),404);
});

test('2 a catastrophic pattern that bypassed validation is cut off by the regex deadline',async t=>{
  const f = await issueFixture(t);
  const {rows:[rule]} = await f.db.pool.query<{id:string}>(`INSERT INTO security_detect_rules(name,pattern,severity,action)
    VALUES('Обход проверки','(.*)(.*)\\2\\1x','high','alert') RETURNING id`);
  const begin = performance.now();
  const result = await classifyText(f.db,'ab'.repeat(2000)+'x',{builtin:false,budgetMs:150,
    rules:[{id:rule!.id,pattern:'(.*)(.*)\\2\\1x',keywords:[],severity:'high',action:'alert'}]});
  const elapsed = performance.now()-begin;
  t.diagnostic('pathological pattern stopped after '+elapsed.toFixed(0)+' ms');
  assert.equal(result,timedOut);
  assert.ok(elapsed<1000,'took '+elapsed.toFixed(0)+' ms');
});
