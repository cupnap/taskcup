import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer,type ServerResponse} from 'node:http';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {recognizeImage} from '../src/modules/security-detect/ocr';
import {SecurityDetectRetention} from '../src/modules/security-detect/retention';
import {detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan,type Fixture} from './fixtures/security-detect';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const recognizedText = 'Снимок экрана без секретов';

async function recognitionStub(t:TestContext,handle:(reply:ServerResponse)=>void) {
  const server = createServer((request,reply)=>{
    assert.equal(request.url,'/ocr');
    request.resume();
    request.on('end',()=>handle(reply));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address==='object');
  withWebhookEnv(t,{SECURITY_DETECT_OCR_URL:'http://127.0.0.1:'+address.port});
}

async function used(f:Fixture,projectId=f.main.id) {
  const {rows:[row]} = await f.db.pool.query<{used:number}>(
    'SELECT coalesce(sum(used),0)::int AS used FROM security_detect_ocr_usage WHERE project_id=$1',[projectId]);
  return row!.used;
}

test('GO1 OCR outage and invalid replies leave the daily allowance available for successful attachment scans',async t=>{
  const replies:[number,string][] = [
    [503,'unavailable'],[200,'{'],[200,JSON.stringify({text:[]})],
    [200,JSON.stringify({text:recognizedText})],[200,JSON.stringify({text:''})],
  ];
  let calls = 0;
  await recognitionStub(t,reply=>{
    const [status,body] = replies[calls++] ?? [503,'unexpected call'];
    reply.writeHead(status,{'content-type':'application/json'}).end(body);
  });
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  await detectionSettings(f,{ocrEnabled:true,ocrDailyLimit:2});
  const image = await readFile(join(__dirname,'fixtures','ocr','access-key.png'));
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Снимки проверки распознавания'}),201);
  async function scan(number:number) {
    const {id} = await uploadAttachment(f,issue.key,'снимок-'+number+'.png',image,'image/png');
    await waitForScan(f,id);
    await queue.drain();
    const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null}>(
      'SELECT status,reason FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
    return row;
  }

  assert.equal((await scan(1))?.reason,'ocrUnavailable');
  assert.equal((await scan(2))?.reason,'ocrUnavailable');
  assert.equal((await scan(3))?.reason,'ocrUnavailable');
  assert.equal(await used(f),0);
  assert.deepEqual(await scan(4),{status:'scanned',reason:null});
  assert.equal(await used(f),1);
  assert.deepEqual(await scan(5),{status:'scanned',reason:null});
  assert.deepEqual(await scan(6),{status:'unscanned',reason:'ocrQuota'});
  assert.equal(await used(f),2);
  assert.equal(calls,5);
});

test('GO1 OCR reserves capacity per project and releases it on cancellation or lease expiry',async t=>{
  const replies:ServerResponse[] = [];
  await recognitionStub(t,reply=>replies.push(reply));
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{ocrEnabled:true,ocrDailyLimit:1});
  const other = await f.project('OTHER');
  const image = await readFile(join(__dirname,'fixtures','ocr','access-key.png'));
  const controller = new AbortController();
  const recognize = (projectId:string,signal=new AbortController().signal)=>recognizeImage(f.db,projectId,image,signal);
  const pending = recognize(f.main.id,controller.signal);
  // Register rejection handling before aborting so the test observes cancellation while the socket is still open.
  const cancellation = pending.catch((error:unknown)=>error);
  await until(()=>replies[0],'first recognition request was not sent');
  try {
    const concurrent = await recognize(f.main.id);
    assert.ok('retryAfterMs' in concurrent,'a pending request reserves capacity without debiting the allowance');
    assert.equal(await used(f),0);
    assert.equal(replies.length,1,'contention does not call the recognition service');
    const independent = recognize(other.id);
    const second = await until(()=>replies[1],'a different project could not use its own allowance');
    second.writeHead(200).end(JSON.stringify({text:recognizedText}));
    assert.deepEqual(await independent,{text:recognizedText});
    assert.equal(await used(f,other.id),1);
  } finally {
    controller.abort();
    assert.equal(await cancellation,controller.signal.reason);
  }
  assert.equal(await used(f),0);
  const retention = f.app.get(SecurityDetectRetention);
  await retention.onModuleDestroy();
  const {rows:[expired]} = await f.db.pool.query<{id:string}>(`INSERT INTO security_detect_ocr_reservations(project_id,day,expires_at)
    VALUES($1,current_date,statement_timestamp()-interval '1 minute') RETURNING id`,[f.main.id]);
  const resumed = recognize(f.main.id);
  const third = await until(()=>replies[2],'project capacity was not restored after the worker lease expired');
  third.writeHead(200).end(JSON.stringify({text:recognizedText}));
  assert.deepEqual(await resumed,{text:recognizedText});
  assert.equal(await used(f),1);
  assert.deepEqual(await recognize(f.main.id),{reason:'ocrQuota'});
  assert.equal(replies.length,3);
  await retention.purge();
  assert.equal((await f.db.pool.query('SELECT 1 FROM security_detect_ocr_reservations WHERE id=$1',[expired!.id])).rowCount,0);
});
