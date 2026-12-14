import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {Issue,Retroscan} from '@taskcup/shared';
import {RetroscanWorker} from '../src/modules/security-detect/retroscan';
import {AttachmentScanQueue} from '../src/modules/security-detect/scan-queue';
import {alertsOf, detectionSettings, manualScanQueue, securityAdmin, uploadAttachment, waitForScan} from './fixtures/security-detect';
import {pdfPages,zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

function withSettings(t:TestContext,values:Record<string,string>) {
  for (const [name,value] of Object.entries(values)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(()=>{ if (original===undefined) delete process.env[name]; else process.env[name]=original; });
  }
}

test('B files that could not be checked carry the reason on the attachment itself',async t=>{
  withSettings(t,{SECURITY_DETECT_SCAN_MAX_BYTES:'1000000'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Материалы поставщика'}),201);
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0x0d]),Buffer.alloc(64)]);
  const files:[string,BlobPart,string|undefined][] = [
    ['схема.png',png,'ocrUnavailable'],
    ['архив.zip',zip([{name:'readme.txt',data:'просто текст'}]),undefined],
    ['видео.mp4',Buffer.concat([Buffer.from([0,0,0,0x20]),Buffer.from('ftypisom'),Buffer.from(Array.from({length:4096},(_,i)=>(i*167+13)&255))]),'unsupportedType'],
    ['журнал.log','строка журнала\n'.repeat(70_000),'tooLarge'],
    ['сломанный.pdf',Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.from(Array.from({length:512},(_,i)=>(i*167+13)&255))]),'parseError'],
    ['заметка.txt','Обычная заметка без секретов',undefined],
  ];
  const ids = new Map<string,string|undefined>();
  for (const [name,content,reason] of files) {
    const {id} = await uploadAttachment(f,issue.key,name,content);
    await waitForScan(f,id);
    ids.set(id,reason);
  }
  await queue.drain();
  const card = await response<Issue & {extensions?:{attachmentScans?:Record<string,{status:string;reason:string}>}}>(
    await f.request(f.viewer,'/issues/'+issue.key),200);
  const marks = card.extensions?.attachmentScans ?? {};
  for (const [id,reason] of ids) assert.deepEqual(marks[id],reason ? {status:'unscanned',reason} : undefined,id);
  await response(await f.request(f.outsider,'/issues/'+issue.key),404);
  const alerts = (await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id);
  assert.deepEqual(alerts.map(alert=>alert.evidence.unscanned),['tooLarge'],'only an unread remainder of text raises an alert');
});

const extractSocket = 'SECURITY_DETECT_EXTRACT_SOCKET';
const retryPath = (id:string) => '/admin/security-detect/attachment-scans/'+id+'/retry';

function docx(text:string) {
  return zip([
    {name:'[Content_Types].xml',data:'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
    {name:'word/document.xml',data:'<w:document><w:p><w:t>'+text+'</w:t></w:p></w:document>'},
  ]);
}

async function scanStatus(f:Awaited<ReturnType<typeof issueFixture>>,id:string) {
  const {rows:[scan]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[];delay:number}>(`
    SELECT status,reason,labels,extract(epoch FROM ready_at-clock_timestamp())::float8 AS delay
    FROM security_detect_attachment_scans WHERE attachment_id=$1`,[id]);
  assert.ok(scan);
  return scan;
}

async function due(f:Awaited<ReturnType<typeof issueFixture>>,id:string) {
  await f.db.pool.query('UPDATE security_detect_attachment_scans SET ready_at=now() WHERE attachment_id=$1',[id]);
}

test('GE2 a temporarily unavailable parser backs off durably and recovers without an administrator',async t=>{
  const socket = process.env[extractSocket];
  assert.ok(socket,'the isolated extractor fixture is configured');
  withSettings(t,{[extractSocket]:'/tmp/taskcup-demo-extractor-absent.sock'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Платёжные реквизиты поставщика'}),201);
  const {id} = await uploadAttachment(f,issue.key,'договор.docx',docx('Ключ доступа ghp_'+'K'.repeat(36)));
  await waitForScan(f,id);
  assert.equal(await queue.slice(),true);
  const failure = await scanStatus(f,id);
  assert.equal(failure.status,'queued','the first failure must leave a durable pending scan');
  assert.ok(failure.delay>0);
  assert.equal(await queue.slice(),false,'the project does not spin on an unavailable parser');
  assert.equal((await alertsOf(f,'dlp')).length,0);

  process.env[extractSocket] = socket;
  await due(f,id);
  await queue.drain();
  const restored = await scanStatus(f,id);
  assert.deepEqual([restored.status,restored.reason,restored.labels],['scanned',null,['accessToken']]);
  assert.equal((await alertsOf(f,'dlp'))[0]?.issueId,issue.id);
});

test('GE2 exhausted retries raise a scan gap and permit an authorized restart or a project retroscan',async t=>{
  const socket = process.env[extractSocket];
  assert.ok(socket,'the isolated extractor fixture is configured');
  withSettings(t,{[extractSocket]:'/tmp/taskcup-demo-extractor-absent.sock'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const retro = f.app.get(RetroscanWorker);
  await retro.onModuleDestroy();
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Документы для сверки поставок'}),201);
  const failed = async (name:string) => {
    const {id} = await uploadAttachment(f,issue.key,name,docx('Ключ доступа ghp_'+'K'.repeat(36)));
    await waitForScan(f,id);
    let previousDelay = 0;
    let delayed = 0;
    for (let attempt=0;attempt<10;attempt++) {
      await due(f,id);
      assert.equal(await queue.slice(),true);
      const scan = await scanStatus(f,id);
      if (scan.status==='unscanned') {
        assert.ok(delayed>=2,'several delayed retries precede a final scan gap');
        assert.equal(scan.reason,'extractorUnavailable');
        return id;
      }
      assert.equal(scan.status,'queued');
      assert.ok(scan.delay>previousDelay,'retry delays are increasing');
      previousDelay = scan.delay;
      delayed++;
    }
    assert.fail('the extractor has a finite retry budget');
  };
  const manualId = await failed('перезапуск.docx');
  const retroId = await failed('плановая-проверка.docx');
  const [incident] = (await alertsOf(f,'dlp')).filter(a=>a.issueId===issue.id);
  assert.equal(incident?.evidence.unscanned,'extractorUnavailable');
  assert.equal(incident?.evidence.count,2);
  const card = await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200);
  assert.deepEqual(card.extensions?.attachmentScans,{
    [manualId]:{status:'unscanned',reason:'extractorUnavailable'},
    [retroId]:{status:'unscanned',reason:'extractorUnavailable'},
  });

  process.env[extractSocket] = socket;
  await response(await f.request(f.viewer,retryPath(manualId),'POST'),403);
  await response(await f.request(f.admin,retryPath('garbage'),'POST'),400);
  await response(await f.request(f.admin,retryPath('00000000-0000-4000-8000-000000000001'),'POST'),404);
  await securityAdmin(f,f.outsider.id);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Закрытые документы расследования',principals:['user:'+f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  assert.deepEqual(
    await response(await f.request(f.outsider,retryPath(manualId),'POST'),404),
    await response(await f.request(f.outsider,retryPath('00000000-0000-4000-8000-000000000001'),'POST'),404),
  );
  await response(await f.request(f.admin,retryPath(manualId),'POST'),202);
  await response(await f.request(f.admin,retryPath(manualId),'POST'),409);
  await queue.drain();
  assert.equal((await scanStatus(f,manualId)).status,'scanned');
  assert.equal((await scanStatus(f,retroId)).status,'unscanned');

  const path = '/admin/security-detect/retroscans';
  const job = await response<Retroscan>(await f.request(f.admin,path,'POST',{projectId:f.main.id}),201);
  while (await retro.advance()) { /* dispatch every ready portion */ }
  const waiting = await response<Retroscan>(await f.request(f.admin,path+'/'+job.id),200);
  assert.equal(waiting.state,'running','completion waits for the pending document scans');
  await queue.drain();
  assert.equal((await scanStatus(f,retroId)).status,'scanned');
  await f.db.pool.query('UPDATE security_detect_retroscans SET ready_at=now() WHERE id=$1',[job.id]);
  while (await retro.advance()) { /* publish completion after attachments finish */ }
  const completed = await response<Retroscan>(await f.request(f.admin,path+'/'+job.id),200);
  assert.equal(completed.state,'completed');
  assert.equal(completed.findings,2);
});

test('GE1 a 501-page PDF reports how many pages were checked and the administrator controls gap alerts',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f,f.outsider.id);
  const queue = await manualScanQueue(f);
  const pdf = pdfPages(Array.from({length:501},(_,index)=>'Manifest '+(index+1)));
  for (const alertOnPartialScan of [true,false]) {
    if (!alertOnPartialScan) await detectionSettings(f,{alertOnPartialScan});
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Акт сверки '+String(alertOnPartialScan)}),201);
    const {id} = await uploadAttachment(f,issue.key,'акт-на-501-странице.pdf',pdf,'application/pdf');
    await waitForScan(f,id);
    await queue.drain();
    const card = await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200);
    const pages = {checked:500,total:501};
    assert.deepEqual(card.extensions?.attachmentScans,{[id]:{status:'unscanned',reason:'tooLarge',pages}});
    const found = (await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id);
    assert.deepEqual(found.map(alert=>alert.evidence),alertOnPartialScan ?
      [{count:1,classifications:[],unscanned:'tooLarge',pages}] : []);
    if (alertOnPartialScan) {
      const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
        name:'Договоры на внутренней проверке',principals:['user:'+f.admin.id],
      }),201);
      await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
      const restricted = (await alertsOf(f,'dlp',f.outsider)).find(alert=>alert.id===found[0]?.id);
      assert.equal(restricted?.contentAccess,'restricted');
      assert.equal(restricted?.evidence.pages,undefined);
    }
  }
});

test('GQ1 a locked attachment at the head of one project leaves another project ready to dispatch',async t=>{
  const f = await issueFixture(t);
  const queue = f.app.get(AttachmentScanQueue);
  await queue.onModuleDestroy();
  const second = await f.project('SUPPLY');
  await f.db.pool.query(`INSERT INTO security_detect_scan_owners(project_id,last_dispatch) VALUES($1,0),($2,1)`,[f.main.id,second.id]);
  const {rows:[first,next]} = await f.db.pool.query<{attachment_id:string}>(`
    INSERT INTO security_detect_attachment_scans(attachment_id,issue_id,project_id,source_id,source_at)
    VALUES(gen_random_uuid(),gen_random_uuid(),$1,gen_random_uuid(),now()),
          (gen_random_uuid(),gen_random_uuid(),$2,gen_random_uuid(),now())
    RETURNING attachment_id`,[f.main.id,second.id]);
  assert.ok(first && next);
  const lock = await f.db.pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT FROM security_detect_attachment_scans WHERE attachment_id=$1 FOR UPDATE',[first.attachment_id]);
    assert.equal((await queue['claim']())?.attachment_id,next.attachment_id);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  assert.equal((await queue['claim']())?.attachment_id,first.attachment_id);
});
