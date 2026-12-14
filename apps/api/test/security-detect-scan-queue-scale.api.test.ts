import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {AttachmentDlp} from '../src/modules/security-detect/attachment-dlp';
import {alertsOf, eventsSince, manualScanQueue, pauseConsumer, securityAdmin, uploadAttachment, waitForScan} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

test('A five megabytes of card-like numbers are scanned whole in slices of at most 600 ms, three times over',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const cards = Array.from({length:300_000},(_,i)=>String(4000000000000000+i*7+1)).join(';').slice(0,5_000_000);
  const token = 'ghp_'+'K'.repeat(36);
  for (let run=1;run<=3;run++) {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Выгрузка платёжного шлюза '+run}),201);
    const paused = await pauseConsumer(f,'security-detect.attachments');
    let handler = 0;
    let attachment:{id:string};
    try {
      attachment = await uploadAttachment(f,issue.key,'payments.csv',cards+'\n'+token+'\n','text/csv');
      const [event] = await eventsSince(f,paused.mark,['issue.attachment.added']);
      const begin = performance.now();
      await f.app.get(AttachmentDlp).scan(event!);
      handler = performance.now()-begin;
    } finally { paused.release(); }
    await waitForScan(f,attachment.id);
    const slices = await queue.drain();
    const longest = Math.max(...slices);
    t.diagnostic(`run=${run} outbox handler ${handler.toFixed(0)} ms, ${slices.length} slices, longest ${longest.toFixed(0)} ms`);
    assert.ok(handler<100,'the outbox handler only queues the file');
    assert.ok(slices.length>1,'the file is read in several turns');
    assert.ok(longest<=600,'slice took '+longest.toFixed(0)+' ms');
    const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===issue.id);
    assert.deepEqual(alert?.evidence.classifications,['accessToken','paymentCard'],'the end of the file was reached');
    assert.equal(alert?.evidence.unscanned,undefined);
  }
});
