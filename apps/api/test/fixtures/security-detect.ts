import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {AuditSettings,DeliveredEvent,DetectionAlert,DetectionKind,DetectionSettings,Page} from '@taskcup/shared';
import {lockSeeds} from '../../src/core/outbox/claims';
import {hashPassword} from '../../src/modules/sessions';
import type {issueFixture} from '../issues-fixture';
import {response} from '../issues-fixture';

export type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Consumer = {consume?(event:DeliveredEvent,signal?:AbortSignal):Promise<unknown>;scan?(event:DeliveredEvent,signal:AbortSignal):Promise<unknown>};
export const alertsPath = '/admin/security-detect/alerts';
export const password = 'Правильный пароль 2026';

export async function securityAdmin(f:Fixture,...ids:string[]) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,...ids]]);
}

// Hold both delivery lanes of a durable subscriber so a test feeds the events itself, in order.
export async function pauseConsumer(f:Fixture,name:string) {
  const client = await f.db.pool.connect();
  try {
    for (const seed of Object.values(lockSeeds)) await client.query('SELECT pg_advisory_lock(hashtextextended($1,$2))',[name,seed]);
    const {rows:[mark]} = await client.query<{position:string}>('SELECT coalesce(max(position),0)::text AS position FROM outbox_events');
    return {
      mark:mark!.position,
      release:()=>client.release(true),
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

export async function eventsSince(f:Fixture,mark:string,types:readonly string[]) {
  const {rows} = await f.db.pool.query<DeliveredEvent>(`SELECT id,type,payload FROM outbox_events
    WHERE position>$1::bigint AND type=ANY($2::text[]) ORDER BY position`,[mark,types]);
  return rows;
}

export async function feed(f:Fixture,mark:string,types:readonly string[],consumer:Consumer) {
  const events = await eventsSince(f,mark,types);
  for (const event of events) {
    if (consumer.consume) await consumer.consume(event);
    else await consumer.scan!(event,new AbortController().signal);
  }
  return events;
}

export async function alertsOf(f:Fixture,kind:DetectionKind,actor=f.admin) {
  const page = await response<Page<DetectionAlert>>(await f.request(actor,alertsPath+'?limit=100&kind='+kind),200);
  return page.items;
}

export async function waitForAlerts(f:Fixture,kind:DetectionKind,count:number,actor=f.admin) {
  let seen:DetectionAlert[] = [];
  for (let attempt=0;attempt<100 && seen.length<count;attempt++) {
    seen = await alertsOf(f,kind,actor);
    if (seen.length<count) await delay(50);
  }
  assert.equal(seen.length,count,kind);
  return seen;
}

export async function detectionSettings(f:Fixture,changes:Partial<DetectionSettings>) {
  const current = await response<DetectionSettings>(await f.request(f.admin,'/admin/security-detect/settings'),200);
  return response<DetectionSettings>(await f.request(f.admin,'/admin/security-detect/settings','PUT',{...current,...changes}),200);
}

export async function auditCoverage(f:Fixture,coverage:Partial<AuditSettings['coverage']>,streamEnabled?:boolean) {
  const current = await response<AuditSettings>(await f.request(f.admin,'/admin/audit/settings'),200);
  return response<AuditSettings>(await f.request(f.admin,'/admin/audit/settings','PUT',{
    ...current,streamEnabled:streamEnabled ?? current.streamEnabled,coverage:{...current.coverage,...coverage},
  }),200);
}

export function trustForwardedAddresses(t:TestContext) {
  const original = process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  t.after(()=>{ if (original===undefined) delete process.env.TRUSTED_PROXY_HOST; else process.env.TRUSTED_PROXY_HOST=original; });
}

export async function withPassword(f:Fixture,id:string) {
  const {rows:[user]} = await f.db.pool.query<{email:string}>('UPDATE users SET password_hash=$2 WHERE id=$1 RETURNING email',
    [id,await hashPassword(password)]);
  return user!.email;
}

export const chrome = (version:number) =>
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'+version+'.0.0.0 Safari/537.36';
export const firefoxLinux = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';

export async function signIn(f:Fixture,email:string,secret:string,address:string,agent=chrome(130)) {
  const res = await fetch(f.base+'/auth/login',{method:'POST',headers:{'content-type':'application/json',origin:'http://taskcup.test',
    'x-taskcup-request':'1','x-forwarded-for':address,'user-agent':agent},body:JSON.stringify({email,password:secret})});
  return {status:res.status,body:await res.text()};
}

// Stop the background scan loop so a test drives each slice itself.
export async function manualScanQueue(f:Fixture) {
  const {AttachmentScanQueue} = await import('../../src/modules/security-detect/scan-queue');
  const queue = f.app.get(AttachmentScanQueue);
  await queue.onModuleDestroy();
  const signal = new AbortController().signal;
  return {
    slice:() => queue.advance(signal),
    // A project is skipped while a concurrent upload holds its turn row, so an empty turn is
    // final only when no ready scan is left.
    async drain() {
      const times:number[] = [];
      for (let idle=0;idle<100;) {
        const begin = performance.now();
        if (await queue.advance(signal)) { times.push(performance.now()-begin); idle = 0; continue; }
        const {rowCount} = await f.db.pool.query(`SELECT FROM security_detect_attachment_scans WHERE status='queued'
          AND ready_at<=now() AND (lease_until IS NULL OR lease_until<now()) LIMIT 1`);
        if (!rowCount) return times;
        idle++;
        await delay(20);
      }
      return times;
    },
  };
}

export async function waitForScan(f:Fixture,attachmentId:string) {
  for (let attempt=0;attempt<200;attempt++) {
    const {rowCount} = await f.db.pool.query('SELECT FROM security_detect_attachment_scans WHERE attachment_id=$1',[attachmentId]);
    if (rowCount) return;
    await delay(25);
  }
  assert.fail('attachment scan was not queued');
}

export async function uploadAttachment(f:Fixture,key:string,name:string,content:BlobPart|Buffer,type='application/octet-stream') {
  const file = new FormData();
  file.set('file',new Blob([Buffer.isBuffer(content) ? new Uint8Array(content) : content],{type}),name);
  return response<{id:string}>(await fetch(f.base+'/issues/'+key+'/attachments',{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:file}),201);
}
