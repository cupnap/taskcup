import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DetectionSeverity,Issue} from '@taskcup/shared';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {alertsOf,detectionSettings,feed,pauseConsumer,securityAdmin} from './fixtures/security-detect';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const contentEvents = ['issue.created','issue.updated','issue.commented','issue.comment.edited'];
const token = 'ghp_'+'Q'.repeat(36);

test('PD findings of one author in one issue form one alert with a counter; contact details are low and escalate once',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Переписка с поставщиками'}),201);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    for (let i=0;i<30;i++)
      await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Ответил поставщику supplier'+i+'@example.test'}),201);
    await response(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{body:'Копия: archive@example.test'}),201);
    await feed(f,paused.mark,contentEvents,f.app.get(SecurityDetectionWorker));
    const grouped = await alertsOf(f,'dlp');
    assert.equal(grouped.length,2,'one alert per author in the issue');
    const own = grouped.find(alert=>alert.actorId===f.member.id)!;
    assert.deepEqual([own.evidence.count,own.severity,own.version,own.evidence.classifications],[30,'low',1,['emailAddress']]);
    const {rows:[events]} = await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM outbox_events
      WHERE type='security-detect.alert.changed' AND payload->>'id'=$1`,[own.id]);
    assert.equal(events?.n,1);
    const {rows:[mark]} = await f.db.pool.query<{position:string}>('SELECT max(position)::text AS position FROM outbox_events');
    await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Ключ для выгрузки '+token}),201);
    await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'И ещё один '+token}),201);
    await feed(f,mark!.position,contentEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const [escalated] = (await alertsOf(f,'dlp')).filter(alert=>alert.actorId===f.member.id);
  assert.deepEqual([escalated!.evidence.count,escalated!.severity,escalated!.version],[32,'critical',2]);
  assert.deepEqual(escalated!.evidence.classifications,['accessToken','emailAddress']);
  const {rows:[events]} = await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM outbox_events
    WHERE type='security-detect.alert.changed' AND payload->>'id'=$1`,[escalated!.id]);
  assert.equal(events?.n,2,'only a new alert and a raised severity notify');
});

test('PE normalization defeats invisible, compatibility, split, encoded and non-breaking spellings without new false positives',async t=>{
  const f = await issueFixture(t);
  const encoded = (value:string) => Buffer.from(value).toString('base64');
  const cases:[string,string,string[]][] = [
    ['plain','key '+token,['accessToken']],
    ['zeroWidth','key ghp​_'+'Q'.repeat(36),['accessToken']],
    ['wordJoiner','key gh⁠p_'+'Q'.repeat(36),['accessToken']],
    ['softHyphenAndControl','key gh­p\u0007_'+'Q'.repeat(36),['accessToken']],
    ['fullwidth','key ｇｈｐ＿'+'Q'.repeat(36),['accessToken']],
    ['base64Key','cfg '+encoded('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n'),['privateKey']],
    ['base64Token','secret: '+encoded('GITHUB_TOKEN='+token),['accessToken','embeddedCredential']],
    ['urlSafeBase64',encoded('-----BEGIN OPENSSH PRIVATE KEY-----').replaceAll('+','-').replaceAll('/','_'),['privateKey']],
    ['splitLines','pass\nword = Sup3rS3cretValue',['embeddedCredential']],
    ['splitValue','password =\n  Sup3rS3cretValue',['embeddedCredential']],
    ['splitHeader','-----BEGIN RSA\nPRIVATE KEY-----',['privateKey']],
    ['nbspCredential','password = Sup3rS3cretValue',['embeddedCredential']],
    ['narrowSpace','api key = Sup3rS3cretValue',['embeddedCredential']],
    ['ordinaryText','Описание поставки.\nСборка 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 прошла\nПароль сменён вчера',[]],
    ['markdownRule','Итоги\n------------------------------\nВсё готово',[]],
  ];
  for (const [name,text,labels] of cases) {
    const {rows:[result]} = await f.db.pool.query<{labels:string[]}>('SELECT taskcup_dlp_classify($1) AS labels',[text]);
    assert.deepEqual(result?.labels,labels,name);
  }
});

test('alert mail stays under the hourly ceiling per recipient and skips low-severity findings',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  await detectionSettings(f,{recipientIds:[f.admin.id],mailHourlyLimit:2});
  const ids:string[] = [];
  const publish = (severity:DetectionSeverity) => f.db.transaction(async tx=>{
    const id = crypto.randomUUID();
    ids.push(id);
    await tx.client.query(`INSERT INTO security_detect_alerts(id,kind,severity,correlation_key,evidence)
      VALUES($1::uuid,'massDelete',$2,$1::uuid::text,'{"count":1,"classifications":[]}')`,[id,severity]);
    tx.publish({type:'security-detect.alert.changed',payload:{id,kind:'massDelete',severity,status:'open'}});
  });
  await publish('low');
  for (let i=0;i<4;i++) await publish('high');
  await until(async()=>{
    const found = await f.db.pool.query(`SELECT FROM outbox_consumers c WHERE c.consumer='security-detect.mail'
      AND NOT EXISTS (SELECT FROM outbox_events e WHERE e.type='security-detect.alert.changed' AND e.payload->>'id'=ANY($1::text[])
        AND (e.writer_xid,e.position)>(c.writer_xid,c.position))`,[ids]);
    return found.rowCount?true:undefined;
  },'mail subscriber processed every alert');
  const {rows} = await f.db.pool.query<{notice_reference:string}>(`SELECT notice_reference FROM mail_delivery
    WHERE notice_template='security-detect.alert' AND user_id=$1`,[f.admin.id]);
  assert.equal(rows.length,2);
  assert.ok(!rows.some(row=>row.notice_reference===ids[0]),'a low-severity alert is not mailed');
});
