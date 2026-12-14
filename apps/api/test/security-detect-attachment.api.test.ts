import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {DetectionAlert,Page} from '@taskcup/shared';
import {AttachmentDlp} from '../src/modules/security-detect/attachment-dlp';
import {alertsOf,feed,manualScanQueue,pauseConsumer,securityAdmin} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

test('new plain-text attachments are scanned without retaining their contents or bypassing issue visibility',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id,key} = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{
    title:'Приложить экспорт настроек склада',
  }),201);
  const secret = 'ghp_'+'Y'.repeat(36);
  const file = new FormData();
  file.set('file',new Blob(['Подготовка к сверке\nКлюч доступа '+secret],{type:'text/plain'}),'настройки.txt');
  const upload = await fetch(f.base+'/issues/'+key+'/attachments',{
    method:'POST',headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:file,
  });
  await response(upload,201);
  const route = '/admin/security-detect/alerts?kind=dlp';
  let finding:DetectionAlert|undefined;
  for (let attempt=0;attempt<40 && !finding;attempt++) {
    const {items} = await response<Page<DetectionAlert>>(await f.request(f.admin,route),200);
    finding=items.find(item=>item.issueId===id);
    if (!finding) await delay(100);
  }
  assert.ok(finding,'the committed attachment should produce a DLP alert');
  assert.equal(finding.actorId,f.member.id);
  assert.ok(finding.evidence.classifications.includes('accessToken'));
  assert.ok(!JSON.stringify(finding).includes(secret));
  await response(await f.request(f.outsider,route),403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.outsider.id]);
  const {id:levelId} = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только для разбора инцидента',principals:['user:'+f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/'+key+'/security','PUT',{levelId}),204);
  const visible = await response<Page<DetectionAlert>>(await f.request(f.outsider,route),200);
  assert.deepEqual(visible.items.map(item=>[item.id,item.contentAccess,item.issueId,item.issueKey]),[[finding.id,'restricted',null,null]]);
  assert.ok(!JSON.stringify(visible).includes(key));
});

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function upload(f:Fixture,key:string,name:string,content:BlobPart,type='application/octet-stream') {
  const file = new FormData();
  file.set('file',new Blob([content],{type}),name);
  return response(await fetch(f.base+'/issues/'+key+'/attachments',{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:file}),201);
}

function withSettings(t:TestContext,values:Record<string,string>) {
  for (const [name,value] of Object.entries(values)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(()=>{ if (original===undefined) delete process.env[name]; else process.env[name]=original; });
  }
}

test('PC text attachments are recognized by content, UTF-16 is decoded and unread remainders are reported',async t=>{
  withSettings(t,{SECURITY_DETECT_SCAN_MAX_BYTES:'1000000'});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----\n';
  const secret = 'ghp_'+'Z'.repeat(36);
  const utf16be = Buffer.from('ключ '+secret,'utf16le').swap16();
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0x0d]),Buffer.from(' token '+secret)]);
  const cases:[string,BlobPart,string[],string|undefined][] = [
    ['id_rsa',key,['privateKey'],undefined],['server.pem',key,['privateKey'],undefined],['tls.key',key,['privateKey'],undefined],
    ['prod.env','GITHUB_TOKEN='+secret+'\n',['accessToken'],undefined],['deploy.sh','#!/bin/sh\nexport TOKEN='+secret+'\n',['accessToken'],undefined],
    ['settings.toml','token = "'+secret+'"\n',['accessToken'],undefined],
    ['utf16.txt',Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('ключ '+secret,'utf16le')]),['accessToken'],undefined],
    ['utf16be.txt',Buffer.concat([Buffer.from([0xfe,0xff]),utf16be]),['accessToken'],undefined],
    ['big.log','строка журнала\n'.repeat(70_000)+secret+'\n',[],'tooLarge'],
  ];
  const paused = await pauseConsumer(f,'security-detect.attachments');
  const expected = new Map<string,[string[],string|undefined]>();
  let binary = '';
  try {
    for (const [name,content,labels,unscanned] of cases) {
      const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Вложение '+name}),201);
      await upload(f,issue.key,name,content);
      expected.set(issue.id,[labels,unscanned]);
    }
    const image = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Снимок экрана'}),201);
    await upload(f,image.key,'screen.png',png,'image/png');
    binary = image.id;
    await feed(f,paused.mark,['issue.attachment.added'],f.app.get(AttachmentDlp));
  } finally { paused.release(); }
  await queue.drain();
  const found = await alertsOf(f,'dlp');
  assert.ok(!found.some(alert=>alert.issueId===binary),'binary content is not treated as text');
  for (const [issueId,[labels,unscanned]] of expected) {
    const alert = found.find(item=>item.issueId===issueId);
    assert.ok(alert,issueId);
    assert.deepEqual(alert.evidence.classifications,labels);
    assert.equal(alert.evidence.unscanned,unscanned);
    assert.equal(alert.severity,labels.length ? 'critical' : 'low');
  }
  assert.ok(!JSON.stringify(found).includes(secret));
});
