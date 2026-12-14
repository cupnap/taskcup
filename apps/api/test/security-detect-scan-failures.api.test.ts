import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DetectionRule,Issue,IssueOptions,Retroscan} from '@taskcup/shared';
import {AttachmentDlp} from '../src/modules/security-detect/attachment-dlp';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {RetroscanWorker} from '../src/modules/security-detect/retroscan';
import {SecurityDetectRetention} from '../src/modules/security-detect/retention';
import {docx,paragraph,run} from './fixtures/office';
import {alertsOf,feed,manualScanQueue,pauseConsumer,securityAdmin,uploadAttachment,waitForScan,type Fixture} from './fixtures/security-detect';
import {zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_N4bW7xQ2kL9vT3mZ8cR5yH1jD6fS0gA2uE7p';
const retroscans = '/admin/security-detect/retroscans';
const utf16 = (text:string) => Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(text,'utf16le')]);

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

async function finishRetroscan(f:Fixture,worker:RetroscanWorker,queue:Awaited<ReturnType<typeof manualScanQueue>>,projectId:string) {
  const job = await response<Retroscan>(await f.request(f.admin,retroscans,'POST',{projectId}),201);
  for (let round=0;round<20;round++) {
    while (await worker.advance()) { /* run every ready portion */ }
    await queue.drain();
    await f.db.pool.query('UPDATE security_detect_retroscans SET ready_at=now() WHERE id=$1',[job.id]);
    const state = await response<Retroscan>(await f.request(f.admin,retroscans+'/'+job.id),200);
    if (state.state!=='running' && state.state!=='queued') return state;
  }
  return response<Retroscan>(await f.request(f.admin,retroscans+'/'+job.id),200);
}

test('text with U+0000 is stored without it: a UTF-16 Word part and a log with NUL bytes are checked to the end',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const word = zip([{name:'[Content_Types].xml',data:'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
    {name:'word/document.xml',data:utf16('<?xml version="1.0" encoding="UTF-16"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
      '<w:body>'+paragraph(run('Реестр ключей: '+token))+'</w:body></w:document>')}]);
  const log = Buffer.concat([Buffer.from('2026-11-30 08:00:01 склад: выгрузка остатков завершена\n'.repeat(400)),
    Buffer.from('2026-11-30 08:15:44 \0\0\0 GITHUB_TOKEN='+token+'\n')]);
  const documented = await upload(f,'Документ в UTF-16','реестр.docx',word);
  const logged = await upload(f,'Журнал выгрузки','выгрузка.log',log);
  await queue.drain();
  assert.deepEqual(await scan(f,documented.id),{status:'scanned',reason:null,labels:['accessToken']});
  assert.deepEqual(await scan(f,logged.id),{status:'scanned',reason:null,labels:['accessToken']});
  const alerts = await alertsOf(f,'dlp');
  for (const {issue} of [documented,logged])
    assert.deepEqual(alerts.filter(alert=>alert.issueId===issue.id).map(alert=>alert.evidence.classifications),[['accessToken']]);
});

test('1 a result that cannot be saved ends as a scan error with an alert, and a retroscan over it completes',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  const {issue,id} = await upload(f,'Ключи поставщика','ключи.env','GITHUB_TOKEN='+token+'\n');
  // The database refuses every final result of this attachment except a scan error, as it refused U+0000.
  await f.db.pool.query(`CREATE FUNCTION pg_temp_refuse_result() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.attachment_id=TG_ARGV[0]::uuid AND NEW.status<>'queued' AND NEW.reason IS DISTINCT FROM 'scanError' THEN
        RAISE EXCEPTION 'invalid byte sequence for encoding "UTF8": 0x00' USING ERRCODE='22021';
      END IF;
      RETURN NEW;
    END $$`);
  await f.db.pool.query(`CREATE TRIGGER refuse_result BEFORE UPDATE ON security_detect_attachment_scans
    FOR EACH ROW EXECUTE FUNCTION pg_temp_refuse_result('${id}')`);
  assert.equal(await queue.slice(),true);
  assert.equal(await queue.slice(),false,'the file is not taken again');
  assert.deepEqual(await scan(f,id),{status:'unscanned',reason:'scanError',labels:['accessToken']});
  const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===issue.id);
  assert.deepEqual([alert?.evidence.classifications,alert?.evidence.unscanned],[['accessToken'],'scanError']);
  const card = await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200);
  assert.deepEqual(card.extensions?.attachmentScans,{[id]:{status:'unscanned',reason:'scanError'}});

  const done = await finishRetroscan(f,worker,queue,f.main.id);
  assert.deepEqual([done.state,done.unscanned],['completed',1]);
  assert.deepEqual(await scan(f,id),{status:'unscanned',reason:'scanError',labels:['accessToken']});
  await f.db.pool.query('DROP TRIGGER refuse_result ON security_detect_attachment_scans');
  await response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+id+'/retry','POST'),202);
  await queue.drain();
  assert.deepEqual(await scan(f,id),{status:'scanned',reason:null,labels:['accessToken']});
});

test('1 a failure that can pass is retried a few times, then ends as a scan error instead of looping',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const {id} = await upload(f,'Выгрузка склада','склад.csv','Артикул;Остаток\n400120;1250\n');
  await f.db.pool.query(`CREATE FUNCTION pg_temp_busy() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status<>'queued' AND NEW.reason IS DISTINCT FROM 'scanError' THEN
        RAISE EXCEPTION 'could not serialize access' USING ERRCODE='40001';
      END IF;
      RETURN NEW;
    END $$`);
  await f.db.pool.query('CREATE TRIGGER busy BEFORE UPDATE ON security_detect_attachment_scans FOR EACH ROW EXECUTE FUNCTION pg_temp_busy()');
  for (let attempt=1;attempt<=3;attempt++) {
    await f.db.pool.query('UPDATE security_detect_attachment_scans SET ready_at=now() WHERE attachment_id=$1',[id]);
    assert.equal(await queue.slice(),true);
    const {rows:[row]} = await f.db.pool.query<{status:string;failures:number}>(
      'SELECT status,failures FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
    assert.deepEqual(row,attempt<3 ? {status:'queued',failures:attempt} : {status:'unscanned',failures:0},'attempt '+attempt);
  }
  assert.equal((await scan(f,id))?.reason,'scanError');
});

async function destination(f:Fixture,key:string) {
  const project = await f.project(key);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[project.id,f.member.id]);
  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/'+project.id+'/issue-options'),200);
  return {project,typeId:options.types.find(type=>type.isDefault)!.id};
}

test('a finding survives a move to another project and the trash while the file waits for its scan',async t=>{
  const socket = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  t.after(()=>{ process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket; });
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const depot = await destination(f,'DEPOT');
  const move = (issue:Issue) => f.request(f.admin,'/issues/'+issue.key+'/move','POST',{projectId:depot.project.id,typeId:depot.typeId});
  const file = 'GITHUB_TOKEN='+token+'\n';
  const moved = await upload(f,'Перенос до проверки','prod.env',file);
  await response(await move(moved.issue),200);
  await queue.drain();
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = '/tmp/taskcup-extractor-unavailable.sock';
  const outage = await upload(f,'Сбой разбора, затем перенос','договор.docx',docx(paragraph(run('Ключ '+token))));
  assert.equal(await queue.slice(),true);
  await response(await move(outage.issue),200);
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket;
  const trashed = await upload(f,'Корзина до проверки','prod.env',file);
  await response(await f.request(f.admin,'/issues/'+trashed.issue.key,'DELETE'),204);
  await f.db.pool.query('UPDATE security_detect_attachment_scans SET ready_at=now() WHERE attachment_id=ANY($1::uuid[])',
    [[moved.id,outage.id,trashed.id]]);
  await queue.drain();
  await response(await f.request(f.admin,'/issues/'+trashed.issue.key+'/restore-trash','POST'),204);
  const alerts = await alertsOf(f,'dlp');
  const of = (issue:Issue) => alerts.filter(alert=>alert.issueId===issue.id).map(alert=>[alert.projectId,alert.evidence.classifications]);
  assert.deepEqual(of(moved.issue),[[depot.project.id,['accessToken']]]);
  assert.deepEqual(of(outage.issue),[[depot.project.id,['accessToken']]]);
  assert.deepEqual(of(trashed.issue),[[f.main.id,['accessToken']]]);
  for (const {id} of [moved,outage,trashed]) assert.deepEqual(await scan(f,id),{status:'scanned',reason:null,labels:['accessToken']});
});

test('a file moved or trashed before its upload event reaches DLP is still scanned and alerted in its current project',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const depot = await destination(f,'DEPOT');
  const rule = await response<DetectionRule>(await f.request(f.admin,'/admin/security-detect/rules','POST',{name:'Кодовое имя',
    pattern:'проект[- ]?феникс',keywords:[],severity:'high',action:'alert',enabled:true}),201);
  const uploads = await pauseConsumer(f,'security-detect.attachments');
  const content = await pauseConsumer(f,'security-detect.correlate');
  const file = 'GITHUB_TOKEN='+token+'\n';
  const created:Record<'control'|'moved'|'trashed',{issue:Issue;id:string}> = {} as never;
  let ruled:Issue;
  try {
    for (const name of ['control','moved','trashed'] as const) {
      const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Выкладка '+name}),201);
      created[name] = {issue,id:(await uploadAttachment(f,issue.key,'prod.env',file)).id};
    }
    ruled = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Запуск проект феникс в марте'}),201);
    for (const issue of [created.moved.issue,ruled])
      await response(await f.request(f.admin,'/issues/'+issue.key+'/move','POST',{projectId:depot.project.id,typeId:depot.typeId}),200);
    await response(await f.request(f.admin,'/issues/'+created.trashed.issue.key,'DELETE'),204);
    assert.equal((await feed(f,uploads.mark,['issue.attachment.added'],f.app.get(AttachmentDlp))).length,3);
    await feed(f,content.mark,['issue.created'],f.app.get(SecurityDetectionWorker));
  } finally {
    uploads.release();
    content.release();
  }
  await queue.drain();
  await response(await f.request(f.admin,'/issues/'+created.trashed.issue.key+'/restore-trash','POST'),204);
  const alerts = await alertsOf(f,'dlp');
  const of = (issue:Issue) => alerts.filter(alert=>alert.issueId===issue.id).map(alert=>[alert.projectId,alert.evidence.classifications,alert.evidence.ruleIds ?? []]);
  assert.deepEqual(of(created.control.issue),[[f.main.id,['accessToken'],[]]]);
  assert.deepEqual(of(created.moved.issue),[[depot.project.id,['accessToken'],[]]]);
  assert.deepEqual(of(created.trashed.issue),[[f.main.id,['accessToken'],[]]]);
  assert.deepEqual(of(ruled!),[[depot.project.id,[],[rule.id]]]);
  for (const {id} of Object.values(created)) assert.deepEqual(await scan(f,id),{status:'scanned',reason:null,labels:['accessToken']});
});

test('4 GQ1 a project with no queued scans leaves the turn order and comes back with its next upload',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const owners = async () => (await f.db.pool.query<{project_id:string}>('SELECT project_id FROM security_detect_scan_owners ORDER BY project_id')).rows
    .map(row=>row.project_id);
  const first = await upload(f,'Накладная','накладная.txt','Накладная № 18 на 240 паллет');
  assert.deepEqual(await owners(),[f.main.id]);
  await queue.drain();
  assert.deepEqual(await owners(),[],'the drained project is no longer an owner');
  const second = await upload(f,'Накладная 2','накладная-2.txt','Ключ '+token);
  assert.deepEqual(await owners(),[f.main.id]);
  await queue.drain();
  assert.deepEqual([await scan(f,first.id),await scan(f,second.id)].map(row=>row?.status),['scanned','scanned']);
  // Owners left from earlier versions, and a queued scan whose owner is missing, are put right by retention.
  await f.db.pool.query(`INSERT INTO security_detect_scan_owners(project_id) SELECT md5('idle '||p)::uuid FROM generate_series(1,1500) p`);
  const orphan = await upload(f,'Накладная 3','накладная-3.txt','Ключ '+token);
  await f.db.pool.query('DELETE FROM security_detect_scan_owners WHERE project_id=$1',[f.main.id]);
  const retention = f.app.get(SecurityDetectRetention);
  while (await retention.purge()>=1000) { /* portions */ }
  assert.deepEqual(await owners(),[f.main.id]);
  await queue.drain();
  assert.equal((await scan(f,orphan.id))?.status,'scanned');
});

test('L1 text behind a binary prefix is read as text and the unreadable header raises a partial-scan alert',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const nul = await upload(f,'Один NUL в начале','config.txt',Buffer.concat([Buffer.from([0]),Buffer.from('# deploy\nGITHUB_TOKEN='+token+'\n')]));
  const zipped = await upload(f,'Подделка под ZIP','config.zip',Buffer.concat([Buffer.from('PK\x03\x04','latin1'),
    Buffer.from('\n# deploy\nGITHUB_TOKEN='+token+'\n')]));
  await queue.drain();
  assert.deepEqual(await scan(f,nul.id),{status:'scanned',reason:null,labels:['accessToken']});
  assert.deepEqual(await scan(f,zipped.id),{status:'unscanned',reason:'parseError',labels:['accessToken']});
  const alerts = await alertsOf(f,'dlp');
  assert.deepEqual(alerts.filter(alert=>alert.issueId===zipped.issue.id).map(alert=>alert.evidence.unscanned),['parseError']);
  const plain = await upload(f,'Подделка без секрета','notes.zip',Buffer.concat([Buffer.from('PK\x03\x04','latin1'),Buffer.from('\nпросто заметка\n')]));
  await queue.drain();
  assert.deepEqual((await alertsOf(f,'dlp')).filter(alert=>alert.issueId===plain.issue.id).map(alert=>alert.evidence),
    [{count:1,classifications:[],unscanned:'parseError'}]);
});

function withSettings(t:import('node:test').TestContext,values:Record<string,string>) {
  for (const [name,value] of Object.entries(values)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(()=>{ if (original===undefined) delete process.env[name]; else process.env[name]=original; });
  }
}

test('L2 L3 a retroscan reads a long record in pieces to its end and counts files it could not check',async t=>{
  withSettings(t,{SECURITY_DETECT_RETROSCAN_PIECE_CHARS:'2000'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  const shift = 'Журнал смены склада: приёмка, размещение, отгрузка паллет по заявкам. ';
  const description = shift.repeat(Math.floor(19_000/shift.length)).slice(0,19_000-60)+'Ключ '+token;
  const long = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Журнал смены',description}),201);
  const image = await upload(f,'Схема склада','схема.png',Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13]),
    Buffer.from(Array.from({length:2048},(_,i)=>(i*167+13)&255))]));
  await queue.drain();
  assert.equal((await scan(f,image.id))?.reason,'ocrUnavailable');
  const done = await finishRetroscan(f,worker,queue,f.main.id);
  assert.deepEqual([done.state,done.unscanned],['completed',1],'the picture without recognition is counted as not checked');
  const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===long.id);
  assert.deepEqual(alert?.evidence.classifications,['accessToken'],'the end of a long description is reached');
});

test('L3 a record whose every piece runs out of time is counted as not checked, and the retroscan still completes',async t=>{
  withSettings(t,{SECURITY_DETECT_RETROSCAN_PIECE_MS:'50'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Накладная',description:'Ключ '+token}),201);
  // The classifier of this test database answers only after the piece deadline.
  await f.db.pool.query('ALTER FUNCTION taskcup_dlp_classify(text) RENAME TO taskcup_dlp_classify_fast');
  await f.db.pool.query(`CREATE FUNCTION taskcup_dlp_classify(content text) RETURNS text[] LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.2); RETURN taskcup_dlp_classify_fast(content); END $$`);
  const done = await finishRetroscan(f,worker,queue,f.main.id);
  assert.deepEqual([done.state,done.unscanned,done.findings],['completed',1,0]);
  assert.equal(done.processed,done.total);
});
