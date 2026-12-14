import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {DeliveredEvent,DetectionRule,DetectionSettings,Issue} from '@taskcup/shared';
import {IssueAttachments} from '../src/modules/issues';
import {AttachmentDlp} from '../src/modules/security-detect/attachment-dlp';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {SecurityDetectRetention} from '../src/modules/security-detect/retention';
import {alertsOf,detectionSettings,eventsSince,manualScanQueue,pauseConsumer,securityAdmin,uploadAttachment,type Fixture} from './fixtures/security-detect';
import {scan,unreachedDocuments} from './fixtures/unchecked-documents';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_'+'T'.repeat(36);
const signal = () => new AbortController().signal;

const alertsFor = async (f:Fixture,issueId:string) => (await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issueId)
  .map(alert=>({classifications:alert.evidence.classifications,unscanned:alert.evidence.unscanned ?? null}));

// A purged issue is not listed any more; its alerts are counted where they are stored.
async function storedAlerts(f:Fixture,issueId:string) {
  const {rows:[row]} = await f.db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM security_detect_alerts WHERE issue_id=$1',[issueId]);
  return row!.count;
}

async function upload(f:Fixture,title:string,file:string) {
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
  const {id} = await uploadAttachment(f,issue.key,'prod.env',file);
  return {issue,id};
}

// Events wait in the outbox while both DLP subscribers are held; the test delivers each one when it chooses.
async function heldDelivery(f:Fixture) {
  const uploads = await pauseConsumer(f,'security-detect.attachments');
  const content = await pauseConsumer(f,'security-detect.correlate');
  const find = async (type:string,match:(event:DeliveredEvent)=>boolean) => {
    const event = (await eventsSince(f,type==='issue.attachment.added' ? uploads.mark : content.mark,[type])).find(match);
    assert.ok(event,type);
    return event;
  };
  return {
    upload:async (attachmentId:string) => f.app.get(AttachmentDlp).scan(await find('issue.attachment.added',
      event=>event.type==='issue.attachment.added' && event.payload.attachmentId===attachmentId)),
    comment:async (issueId:string) => f.app.get(SecurityDetectionWorker).consume(await find('issue.commented',
      event=>event.type==='issue.commented' && event.payload.issueId===issueId)),
    release:() => { uploads.release(); content.release(); },
  };
}

test('an upload and a comment waiting for delivery are checked after an administrator changes detection thresholds',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const held = await heldDelivery(f);
  // The held clients come from the application pool: they go back before the application closes.
  try {
    const file = await upload(f,'Конфигурация выкладки','GITHUB_TOKEN='+token+'\n');
    const discussed = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка поставщика'}),201);
    await response(await f.request(f.member,'/issues/'+discussed.key+'/comments','POST',{body:'Токен для CI: '+token}),201);
    const current = await response<DetectionSettings>(await f.request(f.admin,'/admin/security-detect/settings'),200);
    await detectionSettings(f,{loginThreshold:current.loginThreshold+1,deleteThreshold:current.deleteThreshold+1,
      exportThreshold:current.exportThreshold+1,permissionThreshold:current.permissionThreshold+1,windowMinutes:current.windowMinutes+5});
    await held.upload(file.id);
    await held.comment(discussed.id);
    await queue.drain();
    assert.deepEqual(await scan(f,file.id),{status:'scanned',reason:null,labels:['accessToken']});
    assert.deepEqual(await alertsFor(f,file.issue.id),[{classifications:['accessToken'],unscanned:null}]);
    assert.deepEqual(await alertsFor(f,discussed.id),[{classifications:['accessToken'],unscanned:null}]);
  } finally {
    held.release();
  }
});

test('content checking follows when it was on: written while off is skipped, written while on survives an off and on',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const held = await heldDelivery(f);
  // The held clients come from the application pool: they go back before the application closes.
  try {
    const whileOn = await upload(f,'Загружено при включённой проверке','GITHUB_TOKEN='+token+'\n');
    const offAtDelivery = await upload(f,'Доставлено при выключенной проверке','GITHUB_TOKEN='+token+'\n');
    await detectionSettings(f,{dlpEnabled:false});
    const whileOff = await upload(f,'Загружено при выключенной проверке','GITHUB_TOKEN='+token+'\n');
    await held.upload(offAtDelivery.id);
    await detectionSettings(f,{dlpEnabled:true});
    await held.upload(whileOn.id);
    await held.upload(whileOff.id);
    await queue.drain();
    assert.deepEqual(await scan(f,whileOn.id),{status:'scanned',reason:null,labels:['accessToken']});
    assert.deepEqual(await alertsFor(f,whileOn.issue.id),[{classifications:['accessToken'],unscanned:null}]);
    assert.equal(await scan(f,whileOff.id),null);
    assert.equal(await scan(f,offAtDelivery.id),null);
  } finally {
    held.release();
  }
});

async function blobGone(f:Fixture,id:string) {
  for (let attempt=0;attempt<200;attempt++) {
    try {
      const file = await f.app.get(IssueAttachments).openFile(id,signal());
      await file.close();
    } catch (error) {
      if ((error as {getStatus?:()=>number}).getStatus?.()===404) return;
      throw error;
    }
    await delay(25);
  }
  assert.fail('the attachment file was not removed');
}

test('L2 an upload whose file is deleted or purged before the event arrives is recorded as deleted, without an alert',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const held = await heldDelivery(f);
  // The held clients come from the application pool: they go back before the application closes.
  try {
    const secret = 'GITHUB_TOKEN='+token+'\n';
    const removed = await upload(f,'Вложение удалено до проверки',secret);
    const purged = await upload(f,'Задача очищена из корзины',secret);
    const control = await upload(f,'Обычная загрузка',secret);
    await response(await f.request(f.member,'/issues/'+removed.issue.key+'/attachments/'+removed.id,'DELETE'),204);
    await response(await f.request(f.admin,'/issues/'+purged.issue.key,'DELETE'),204);
    await response(await f.request(f.admin,'/issues/'+purged.issue.key+'/purge-trash','POST',{confirm:true}),204);
    await blobGone(f,removed.id);
    await blobGone(f,purged.id);
    for (const file of [removed,purged,control]) await held.upload(file.id);
    await queue.drain();
    for (const file of [removed,purged]) {
      assert.deepEqual(await scan(f,file.id),{status:'unscanned',reason:'deleted',labels:[]});
      assert.equal(await storedAlerts(f,file.issue.id),0);
    }
    assert.deepEqual(await alertsFor(f,control.issue.id),[{classifications:['accessToken'],unscanned:null}]);
    await f.app.get(SecurityDetectRetention).purge();
    assert.equal((await scan(f,removed.id))?.reason,'deleted','the record outlives the attachment like an alert');
  } finally {
    held.release();
  }
});

test('L2 a file removed while its scan waits in the queue is recorded as deleted, without an alert',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const file = await upload(f,'Конфигурация выкладки','GITHUB_TOKEN='+token+'\n');
  for (let attempt=0;attempt<200 && !await scan(f,file.id);attempt++) await delay(25);
  await response(await f.request(f.member,'/issues/'+file.issue.key+'/attachments/'+file.id,'DELETE'),204);
  await blobGone(f,file.id);
  await queue.drain();
  assert.deepEqual(await scan(f,file.id),{status:'unscanned',reason:'deleted',labels:[]});
  assert.equal(await storedAlerts(f,file.issue.id),0);
});

test('L3 a rule switched off while a file is being checked no longer raises an alert',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const rule = await response<DetectionRule>(await f.request(f.admin,'/admin/security-detect/rules','POST',
    {name:'Кодовое слово склада',pattern:null,keywords:['кодовоеслово'],severity:'high',action:'alert',enabled:true}),201);
  const filler = ('строка журнала склада '.repeat(40)+'\n').repeat(6000);
  const log = await upload(f,'Журнал с кодовым словом','кодовоеслово\n'+filler+'кодовоеслово\n'+filler);
  for (let attempt=0;attempt<200 && !await scan(f,log.id);attempt++) await delay(25);
  await queue.slice();
  const {rows:[mid]} = await f.db.pool.query<{status:string;rule_ids:string[]}>(
    'SELECT status,rule_ids FROM security_detect_attachment_scans WHERE attachment_id=$1',[log.id]);
  assert.deepEqual(mid,{status:'queued',rule_ids:[rule.id]},'the rule matched before it was switched off');
  await response(await f.request(f.admin,'/admin/security-detect/rules/'+rule.id,'PUT',{name:rule.name,pattern:null,
    keywords:['кодовоеслово'],severity:'high',action:'alert',enabled:false,version:rule.version}),200);
  await queue.drain();
  assert.deepEqual(await alertsFor(f,log.issue.id),[]);
  assert.equal((await scan(f,log.id))?.status,'scanned');
});

test('L2 a file lost from storage while its attachment exists is not passed off as deleted',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  const file = await upload(f,'Конфигурация выкладки','GITHUB_TOKEN='+token+'\n');
  for (let attempt=0;attempt<200 && !await scan(f,file.id);attempt++) await delay(25);
  await f.db.pool.query('UPDATE issue_attachments SET blob_id=gen_random_uuid() WHERE id=$1',[file.id]);
  await queue.drain();
  assert.deepEqual(await scan(f,file.id),{status:'unscanned',reason:'parseError',labels:[]});
  assert.deepEqual(await alertsFor(f,file.issue.id),[{classifications:[],unscanned:'parseError'}]);
});

test('L5 after the parser comes back and a scan is restarted, its alert says what the file mark says',async t=>{
  const socket = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  t.after(()=>{ process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket; });
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = '/tmp/taskcup-extract-absent.sock';
  const document = async (title:string,name:string) => {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
    const {id} = await uploadAttachment(f,issue.key,name,readFileSync(join(__dirname,'fixtures/office-files',name)));
    for (let attempt=0;attempt<200 && !await scan(f,id);attempt++) await delay(25);
    return {issue,id};
  };
  const locked = await document('Протокол под паролем','enc.odt');
  const plain = await document('Обычный протокол','header.odt');
  for (let round=0;round<6;round++) {
    await queue.drain();
    await f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now() WHERE status='queued'");
  }
  for (const file of [locked,plain]) {
    assert.equal((await scan(f,file.id))?.reason,'extractorUnavailable');
    assert.deepEqual(await alertsFor(f,file.issue.id),[{classifications:[],unscanned:'extractorUnavailable'}]);
  }
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket;
  for (const file of [locked,plain]) await response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+file.id+'/retry','POST'),202);
  await queue.drain();
  assert.deepEqual(await scan(f,locked.id),{status:'unscanned',reason:'encrypted',labels:[]});
  assert.deepEqual(await alertsFor(f,locked.issue.id),[{classifications:[],unscanned:'encrypted'}]);
  assert.deepEqual(await scan(f,plain.id),{status:'scanned',reason:null,labels:['accessToken']});
  assert.deepEqual(await alertsFor(f,plain.issue.id),[{classifications:['accessToken'],unscanned:null}]);
  const clean = await document('Протокол без секретов','hiddenfield.docx');
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = '/tmp/taskcup-extract-absent.sock';
  for (let round=0;round<6;round++) {
    await queue.drain();
    await f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now() WHERE status='queued'");
  }
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket;
  await response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+clean.id+'/retry','POST'),202);
  await queue.drain();
  assert.deepEqual(await scan(f,clean.id),{status:'scanned',reason:null,labels:[]});
  const {rows:[settled]} = await f.db.pool.query<{status:string;unscanned:string|null}>(
    "SELECT status,evidence->>'unscanned' AS unscanned FROM security_detect_alerts WHERE issue_id=$1",[clean.issue.id]);
  assert.deepEqual(settled,{status:'resolved',unscanned:null});
});

test('L6 a file deleted while its scan is under way is recorded as deleted, not as damaged',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:true});
  const queue = await manualScanQueue(f);
  const filler = ('строка журнала склада '.repeat(40)+'\n').repeat(6000);
  const log = await upload(f,'Журнал выкладки',filler+filler+'GITHUB_TOKEN='+token+'\n');
  for (let attempt=0;attempt<200 && !await scan(f,log.id);attempt++) await delay(25);
  await queue.slice();
  assert.equal((await scan(f,log.id))?.status,'queued','the scan is under way');
  await response(await f.request(f.member,'/issues/'+log.issue.key+'/attachments/'+log.id,'DELETE'),204);
  await blobGone(f,log.id);
  await queue.drain();
  assert.deepEqual(await scan(f,log.id),{status:'unscanned',reason:'deleted',labels:[]});
  assert.equal(await storedAlerts(f,log.issue.id),0);
});

test('M1 a shared alert is resolved only when every file behind it is checked',async t=>{
  const {f,queue,ids:[first,second,third],restart,unchecked,alerts} = await unreachedDocuments(t,['hiddenfield.docx','split-white.docx','hiddenfield.docx']);
  await restart(first!);
  await queue.drain();
  assert.equal((await scan(f,first!))?.status,'scanned');
  assert.deepEqual(await alerts(),[unchecked],'two files are still unchecked');
  // The second file is checked while the third still waits for its own restart.
  await restart(second!);
  await queue.slice();
  await restart(third!);
  await f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now()+interval '1 hour' WHERE attachment_id=$1",[third]);
  await queue.drain();
  assert.equal((await scan(f,second!))?.status,'scanned');
  assert.equal((await scan(f,third!))?.status,'queued');
  assert.deepEqual(await alerts(),[unchecked],'the third file waits in the queue');
  await f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now() WHERE attachment_id=$1",[third]);
  await queue.drain();
  assert.deepEqual(await alerts(),[{status:'resolved',unscanned:null,classifications:[]}]);
});

test('M1 a file found encrypted keeps the shared alert open whichever file is restarted last',async t=>{
  for (const order of [[0,1],[1,0]]) await t.test('порядок '+order.join('-'),async t=>{
    const {queue,ids,restart,alerts} = await unreachedDocuments(t,['hiddenfield.docx','enc.odt']);
    for (const index of order) { await restart(ids[index]!); await queue.drain(); }
    assert.deepEqual(await alerts(),[{status:'open',unscanned:'encrypted',classifications:[]}]);
  });
});

test('M1 a file deleted before its restarted scan stays named by the shared alert',async t=>{
  const {f,queue,issue,ids:[clean,gone],restart,alerts} = await unreachedDocuments(t,['hiddenfield.docx','header.odt']);
  await restart(gone!);
  await response(await f.request(f.member,'/issues/'+issue.key+'/attachments/'+gone,'DELETE'),204);
  await blobGone(f,gone!);
  await queue.drain();
  assert.equal((await scan(f,gone!))?.reason,'deleted');
  await restart(clean!);
  await queue.drain();
  assert.deepEqual(await alerts(),[{status:'open',unscanned:'deleted',classifications:[]}]);
});

test('M1 a file deleted without a restart stays named after its scan mark is purged',async t=>{
  const {f,queue,issue,ids:[clean,gone],restart,unchecked,alerts} = await unreachedDocuments(t,['hiddenfield.docx','header.odt']);
  await response(await f.request(f.member,'/issues/'+issue.key+'/attachments/'+gone,'DELETE'),204);
  await blobGone(f,gone!);
  await f.app.get(SecurityDetectRetention).purge();
  assert.equal(await scan(f,gone!),null);
  await restart(clean!);
  await queue.drain();
  assert.deepEqual(await alerts(),[unchecked]);
});

test('M1 a file restarted after an administrator closed the alert does not hold the reopened alert',async t=>{
  const {f,queue,ids:[first,second],restart,alerts} = await unreachedDocuments(t,['hiddenfield.docx','split-white.docx']);
  const move = async (status:string) => {
    const [alert] = (await alertsOf(f,'dlp'));
    await response(await f.request(f.admin,'/admin/security-detect/alerts/'+alert!.id,'PATCH',{status,version:alert!.version}),200);
  };
  await move('resolved');
  await restart(first!);
  await queue.drain();
  await move('investigating');
  await restart(second!);
  await queue.drain();
  assert.deepEqual(await alerts(),[{status:'resolved',unscanned:null,classifications:[]}]);
});

test('a restarted scan that finishes while content checking is off revises its alert',async t=>{
  const {f,queue,ids:[file],restart,alerts} = await unreachedDocuments(t,['header.odt']);
  await restart(file!);
  await detectionSettings(f,{dlpEnabled:false});
  await queue.drain();
  await detectionSettings(f,{dlpEnabled:true});
  await queue.drain();
  assert.deepEqual(await scan(f,file!),{status:'scanned',reason:null,labels:['accessToken']});
  assert.deepEqual(await alerts(),[{status:'open',unscanned:null,classifications:['accessToken']}]);
});

test('a restarted scan that finishes while content checking is off raises no new alert',async t=>{
  const {f,queue,ids:[file],restart,alerts} = await unreachedDocuments(t,['header.odt']);
  await restart(file!);
  await detectionSettings(f,{dlpEnabled:false});
  await f.db.pool.query("UPDATE security_detect_alerts SET status='dismissed' WHERE kind='dlp'");
  await queue.drain();
  assert.deepEqual(await scan(f,file!),{status:'scanned',reason:null,labels:['accessToken']});
  assert.equal((await alerts()).length,1);
});

test('a restarted scan whose file is deleted after thresholds change is recorded as deleted in its alert',async t=>{
  const {f,queue,issue,ids:[file],restart,alerts} = await unreachedDocuments(t,['header.odt']);
  await restart(file!);
  const current = await response<DetectionSettings>(await f.request(f.admin,'/admin/security-detect/settings'),200);
  await detectionSettings(f,{windowMinutes:current.windowMinutes+5,loginThreshold:current.loginThreshold+1});
  await response(await f.request(f.member,'/issues/'+issue.key+'/attachments/'+file,'DELETE'),204);
  await blobGone(f,file!);
  await queue.drain();
  assert.equal((await scan(f,file!))?.reason,'deleted');
  assert.deepEqual(await alerts(),[{status:'open',unscanned:'deleted',classifications:[]}]);
});

test('an upload deleted before its event, delivered twice after thresholds change, is recorded as deleted once',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const held = await heldDelivery(f);
  try {
    const file = await upload(f,'Выкладка','GITHUB_TOKEN='+token+'\n');
    const current = await response<DetectionSettings>(await f.request(f.admin,'/admin/security-detect/settings'),200);
    await detectionSettings(f,{deleteThreshold:current.deleteThreshold+1});
    await response(await f.request(f.member,'/issues/'+file.issue.key+'/attachments/'+file.id,'DELETE'),204);
    await blobGone(f,file.id);
    for (let delivery=0;delivery<2;delivery++) {
      await held.upload(file.id);
      await queue.drain();
    }
    assert.deepEqual(await scan(f,file.id),{status:'unscanned',reason:'deleted',labels:[]});
    assert.equal(await storedAlerts(f,file.issue.id),0);
  } finally {
    held.release();
  }
});

test('restarting a scan by a garbage or unknown id is refused as a client error',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  for (const id of ['not-a-uuid','00000000-0000-0000-0000-000000000000','%00',"'||1"]) {
    const {status} = await f.request(f.admin,'/admin/security-detect/attachment-scans/'+encodeURIComponent(id)+'/retry','POST');
    assert.ok(status>=400 && status<500,id+' '+status);
  }
});

// Earlier off periods are not remembered (settings.ts): what they left in the outbox is checked rather than dropped.
test('written in an earlier off period and delivered after a later one is checked',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const held = await heldDelivery(f);
  try {
    await detectionSettings(f,{dlpEnabled:false});
    const file = await upload(f,'При выключенной проверке','GITHUB_TOKEN='+token+'\n');
    for (const dlpEnabled of [true,false,true]) await detectionSettings(f,{dlpEnabled});
    await held.upload(file.id);
    await queue.drain();
    assert.deepEqual(await scan(f,file.id),{status:'scanned',reason:null,labels:['accessToken']});
    assert.deepEqual(await alertsFor(f,file.issue.id),[{classifications:['accessToken'],unscanned:null}]);
  } finally {
    held.release();
  }
});
