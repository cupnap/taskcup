import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {issueFixture,response} from '../issues-fixture';
import {detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,type Fixture} from './security-detect';

export async function scan(f:Fixture,id:string) {
  const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
    'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
  return row ?? null;
}

export const absentParser = '/tmp/taskcup-extract-absent.sock';
export const office = (name:string) => readFileSync(join(__dirname,'office-files',name));

export async function storedAlert(f:Fixture,issueId:string) {
  const {rows} = await f.db.pool.query<{status:string;unscanned:string|null;classifications:string[]}>(
    `SELECT status,evidence->>'unscanned' AS unscanned,
      ARRAY(SELECT jsonb_array_elements_text(evidence->'classifications')) AS classifications
     FROM security_detect_alerts WHERE issue_id=$1 AND kind='dlp' ORDER BY created_at`,[issueId]);
  return rows;
}

// Documents of one author in one issue that the parser could not be reached for: one alert for all of them.
export async function unreachedDocuments(t:TestContext,names:string[]) {
  const socket = process.env.SECURITY_DETECT_EXTRACT_SOCKET;
  t.after(()=>{ process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket; });
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = absentParser;
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Протоколы сверки'}),201);
  const ids:string[] = [];
  for (const name of names) {
    const {id} = await uploadAttachment(f,issue.key,name,office(name));
    for (let attempt=0;attempt<200 && !await scan(f,id);attempt++) await delay(25);
    ids.push(id);
  }
  for (let round=0;round<6;round++) {
    await queue.drain();
    await f.db.pool.query("UPDATE security_detect_attachment_scans SET ready_at=now() WHERE status='queued'");
  }
  for (const id of ids) assert.equal((await scan(f,id))?.reason,'extractorUnavailable');
  const unchecked = {status:'open',unscanned:'extractorUnavailable',classifications:[]};
  assert.deepEqual(await storedAlert(f,issue.id),[unchecked]);
  process.env.SECURITY_DETECT_EXTRACT_SOCKET = socket;
  const restart = async (id:string) => response(await f.request(f.admin,'/admin/security-detect/attachment-scans/'+id+'/retry','POST'),202);
  return {f,queue,issue,ids,restart,unchecked,alerts:()=>storedAlert(f,issue.id)};
}
