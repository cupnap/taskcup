import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {DetectionRule,Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {AttachmentScanQueue} from '../src/modules/security-detect/scan-queue';
import {docx,paragraph,pdfObjects,pdfStream,run} from './fixtures/office';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan,type Fixture} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_V3nK8qT1wZ6xR9mL2cP5yH7jD4fS0gA2uE7b';
const signal = () => new AbortController().signal;

async function scan(f:Fixture,id:string) {
  const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
    'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
  return row;
}

async function upload(f:Fixture,title:string,name:string,file:Buffer|string) {
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
  const {id} = await uploadAttachment(f,issue.key,name,file);
  await waitForScan(f,id);
  return {issue,id};
}

const alertsFor = async (f:Fixture,issue:Issue) => (await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id);

test('L1 a document the parser cannot read is marked and the administrator is alerted',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  const broken = await upload(f,'Сломанный акт','акт.pdf',Buffer.concat([Buffer.from('%PDF-1.7\n'),randomBytes(8192)]));
  await queue.drain();
  assert.deepEqual(await scan(f,broken.id),{status:'unscanned',reason:'parseError',labels:[]});
  const alerts = await alertsFor(f,broken.issue);
  assert.equal(alerts.length,1);
  assert.equal(alerts[0]!.evidence.unscanned,'parseError');
});

test('L2 with image recognition on, pictures inside documents are marked as not checked without an alert of their own',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const withPicture = docx(paragraph(run('Схема склада на рисунке')));
  const before = await upload(f,'Схема без распознавания','схема.docx',withPicture);
  await queue.drain();
  assert.deepEqual(await scan(f,before.id),{status:'scanned',reason:null,labels:[]});
  await detectionSettings(f,{ocrEnabled:true});
  const plain = await upload(f,'Схема','схема.docx',withPicture);
  const secret = await upload(f,'Схема с ключом','ключ.docx',docx(paragraph(run('Ключ '+token))));
  const scanned = await upload(f,'Скан акта','акт.pdf',pdfObjects(['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>',
    pdfStream('q 595 0 0 842 0 0 cm /Im1 Do Q'),pdfStream(Buffer.alloc(64,0x80),'<< /Type /XObject /Subtype /Image /Width 8 /Height 8 '+
      '/ColorSpace /DeviceGray /BitsPerComponent 8 /Length LEN >>')]));
  const text = await upload(f,'Журнал','app.log','Выкладка прошла успешно\n');
  await queue.drain();
  assert.deepEqual(await scan(f,plain.id),{status:'unscanned',reason:'imagesUnchecked',labels:[]});
  assert.deepEqual(await scan(f,scanned.id),{status:'unscanned',reason:'imagesUnchecked',labels:[]});
  assert.deepEqual(await scan(f,text.id),{status:'scanned',reason:null,labels:[]});
  assert.deepEqual(await alertsFor(f,plain.issue),[]);
  assert.deepEqual(await alertsFor(f,scanned.issue),[]);
  const [alert] = await alertsFor(f,secret.issue);
  assert.deepEqual([alert?.evidence.classifications,alert?.evidence.unscanned],[['accessToken'],'imagesUnchecked']);
});

test('L3 a secret in an attachment deleted before its scan still raises an alert, so a retroscan finding always has one',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const removed = await upload(f,'Конфигурация выкладки','prod.env','GITHUB_TOKEN='+token+'\n');
  await response(await f.request(f.member,'/issues/'+removed.issue.key+'/attachments/'+removed.id,'DELETE'),204);
  await queue.drain();
  const alerts = await alertsFor(f,removed.issue);
  assert.deepEqual(alerts.map(alert=>[alert.projectId,alert.evidence.classifications]),[[f.main.id,['accessToken']]]);
});

test('L4 a rule deleted while a file is being checked does not leave an empty low alert behind',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const rule = await response<DetectionRule>(await f.request(f.admin,'/admin/security-detect/rules','POST',
    {name:'Кодовое слово склада',pattern:null,keywords:['кодовоеслово'],severity:'high',action:'alert',enabled:true}),201);
  const filler = ('строка журнала склада '.repeat(40)+'\n').repeat(6000);
  const log = await upload(f,'Журнал с кодовым словом','app.log','кодовоеслово\n'+filler+'кодовоеслово\n'+filler);
  await queue.slice();
  const {rows:[mid]} = await f.db.pool.query<{status:string;rule_ids:string[]}>(
    'SELECT status,rule_ids FROM security_detect_attachment_scans WHERE attachment_id=$1',[log.id]);
  assert.deepEqual(mid,{status:'queued',rule_ids:[rule.id]},'the rule matched before it was deleted');
  await response(await f.request(f.admin,'/admin/security-detect/rules/'+rule.id,'DELETE'),204);
  await queue.drain();
  assert.deepEqual(await alertsFor(f,log.issue),[]);
});

test('L5 a parser timeout can be restarted by an administrator',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const slow = await upload(f,'Большой реестр','реестр.docx',docx(paragraph(run('Реестр поставок'))));
  await queue.drain();
  await f.db.pool.query("UPDATE security_detect_attachment_scans SET status='unscanned',reason='timeout' WHERE attachment_id=$1",[slow.id]);
  await response(await f.request(f.member,'/admin/security-detect/attachment-scans/'+slow.id+'/retry','POST'),403);
  await response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+slow.id+'/retry','POST'),202);
  await queue.drain();
  assert.deepEqual(await scan(f,slow.id),{status:'scanned',reason:null,labels:[]});
  await f.db.pool.query("UPDATE security_detect_attachment_scans SET status='unscanned',reason='limitsExceeded' WHERE attachment_id=$1",[slow.id]);
  await response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+slow.id+'/retry','POST'),409);
});

test('L6 the scan size limit cannot exceed the parser body limit, and a body over it is refused as too large',async t=>{
  const saved = {scan:process.env.SECURITY_DETECT_SCAN_MAX_BYTES,parser:process.env.SECURITY_DETECT_EXTRACT_MAX_BYTES};
  t.after(()=>{
    for (const [name,value] of [['SECURITY_DETECT_SCAN_MAX_BYTES',saved.scan],['SECURITY_DETECT_EXTRACT_MAX_BYTES',saved.parser]] as const) {
      if (value===undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  process.env.SECURITY_DETECT_SCAN_MAX_BYTES = '40000000';
  delete process.env.SECURITY_DETECT_EXTRACT_MAX_BYTES;
  const build = () => new AttachmentScanQueue({} as never,{} as never,{} as never,{} as never);
  assert.throws(build,/SECURITY_DETECT_SCAN_MAX_BYTES=40000000 exceeds the document parser limit SECURITY_DETECT_EXTRACT_MAX_BYTES=25000000/);
  process.env.SECURITY_DETECT_EXTRACT_MAX_BYTES = '50000000';
  assert.doesNotThrow(build);
  process.env.SECURITY_DETECT_SCAN_MAX_BYTES = '20000000';
  delete process.env.SECURITY_DETECT_EXTRACT_MAX_BYTES;
  assert.doesNotThrow(build);
  assert.deepEqual(await extractDocument(Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(26_000_000,0x20)]),signal()),{reason:'tooLarge'});
});
