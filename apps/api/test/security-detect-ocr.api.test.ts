import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

// Runs against the real recognition container: make test-api API_TESTS=test/security-detect-ocr.api.test.ts
const service = process.env.SECURITY_DETECT_OCR_TEST_URL;

test('3 the recognition container reads an access key from a screenshot',{skip:!service && 'needs the ocr compose profile'},async t=>{
  withWebhookEnv(t,{SECURITY_DETECT_OCR_URL:service!,OUTBOUND_ALLOWLIST:new URL(service!).hostname});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  await detectionSettings(f,{ocrEnabled:true});
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Скриншот консоли облака'}),201);
  const image = await readFile(join(__dirname,'fixtures','ocr','access-key.png'));
  const {id} = await uploadAttachment(f,issue.key,'консоль.png',image,'image/png');
  await waitForScan(f,id);
  const begin = performance.now();
  await queue.drain();
  t.diagnostic('recognized in '+(performance.now()-begin).toFixed(0)+' ms');
  const {rows:[scan]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
    'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
  assert.deepEqual(scan,{status:'scanned',reason:null,labels:['accessToken']});
});
