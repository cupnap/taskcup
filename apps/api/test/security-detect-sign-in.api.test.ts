import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuditEntry,Page} from '@taskcup/shared';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {
  alertsOf,chrome,feed,firefoxLinux,password,pauseConsumer,securityAdmin,signIn,trustForwardedAddresses,withPassword,
} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

const signInEvents = ['security-detect.sign-in'];
const failures = async (f:Awaited<ReturnType<typeof issueFixture>>) =>
  (await response<Page<AuditEntry>>(await f.request(f.admin,'/admin/audit?outcome=failure&action=auth.sign-in&limit=100'),200)).items;

test('P2A PB guessing one address records every refused attempt with its target and alerts without revealing accounts',async t=>{
  trustForwardedAddresses(t);
  const f = await issueFixture(t);
  await securityAdmin(f);
  const victim = await withPassword(f,f.member.id);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  const unknown = 'supply-'+crypto.randomUUID()+'@example.test';
  const real:{status:number;body:string}[] = [];
  const missing:{status:number;body:string}[] = [];
  try {
    for (let attempt=1;attempt<=6;attempt++) {
      real.push(await signIn(f,victim,'Неверный пароль '+attempt,'198.51.100.10'));
      missing.push(await signIn(f,unknown,'Неверный пароль '+attempt,'198.51.100.20'));
    }
    assert.deepEqual(real.map(r=>r.status),[401,401,401,400,400,400]);
    assert.deepEqual(missing,real);
    const entries = await failures(f);
    assert.equal(entries.length,12);
    const own = entries.filter(entry=>entry.ip==='198.51.100.10');
    assert.ok(own.every(entry=>entry.objectId===f.member.id && entry.actorId===null && entry.objectName===null));
    assert.deepEqual(own.map(entry=>entry.event).sort(),[
      'signInChallenged','signInChallenged','signInChallenged','signInFailed','signInFailed','signInFailed']);
    const other = entries.filter(entry=>entry.ip==='198.51.100.20');
    assert.equal(new Set(other.map(entry=>entry.objectName)).size,1);
    assert.match(other[0]!.objectName ?? '',/^login:[a-f0-9]{64}$/);
    assert.ok(other.every(entry=>entry.objectId===null));
    assert.ok(!JSON.stringify(entries).includes(unknown));
    await feed(f,paused.mark,signInEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const found = await alertsOf(f,'suspiciousLogin');
  assert.equal(found.length,2,'one alert per guessing address, none per account for a single source');
  assert.ok(found.every(alert=>alert.targetId===null && alert.evidence.count>=5));
  assert.ok(found.every(alert=>alert.evidence.factors?.includes('failedAttempts')));
});

test('PB attempts from eight addresses against one account raise one account alert and throttling is audited',async t=>{
  trustForwardedAddresses(t);
  const f = await issueFixture(t);
  await securityAdmin(f);
  const victim = await withPassword(f,f.member.id);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    const statuses:number[] = [];
    for (let i=1;i<=8;i++) statuses.push((await signIn(f,victim,'Неверный '+i,'198.51.100.'+i)).status);
    assert.deepEqual(statuses,[401,401,401,400,400,400,400,400]);
    await f.db.pool.query("UPDATE login_limits SET attempts=1000 WHERE bucket LIKE 'ip:%'");
    assert.equal((await signIn(f,victim,'Ещё попытка','198.51.100.8')).status,429);
    const entries = await failures(f);
    assert.equal(entries.length,9);
    assert.ok(entries.every(entry=>entry.objectId===f.member.id));
    assert.equal(entries.filter(entry=>entry.event==='signInThrottled').length,1);
    await feed(f,paused.mark,signInEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const found = await alertsOf(f,'suspiciousLogin');
  assert.equal(found.length,1);
  assert.equal(found[0]!.targetId,f.member.id);
  assert.ok(found[0]!.evidence.factors?.includes('manySources'));
  assert.ok(found[0]!.evidence.count>=5);
});

test('PJ browser updates and address changes inside one network stay quiet; a new device on a new network alerts',async t=>{
  trustForwardedAddresses(t);
  const f = await issueFixture(t);
  await securityAdmin(f);
  const [member,viewer,outsider] = [await withPassword(f,f.member.id),await withPassword(f,f.viewer.id),await withPassword(f,f.outsider.id)];
  await f.db.pool.query('UPDATE account_security_policy SET captcha_after=0');
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    const statuses = [
      await signIn(f,member,password,'203.0.113.1',chrome(130)),await signIn(f,member,password,'203.0.113.1',chrome(131)),
      await signIn(f,viewer,password,'203.0.113.2',chrome(130)),await signIn(f,viewer,password,'203.0.113.102',chrome(130)),
      await signIn(f,outsider,password,'203.0.113.3',chrome(130)),await signIn(f,outsider,password,'198.51.100.77',firefoxLinux),
    ].map(r=>r.status);
    assert.deepEqual(statuses,[200,200,200,200,200,200]);
    await feed(f,paused.mark,signInEvents,f.app.get(SecurityDetectionWorker));
    const found = await alertsOf(f,'suspiciousLogin');
    assert.equal(found.length,1,'only the new device from a new network is suspicious');
    assert.equal(found[0]!.actorId,f.outsider.id);
    assert.equal(found[0]!.targetId,f.outsider.id);
    assert.deepEqual(found[0]!.evidence.factors,['newDevice','newNetwork']);
    const {rows:[mark]} = await f.db.pool.query<{position:string}>('SELECT max(position)::text AS position FROM outbox_events');
    for (let i=1;i<=4;i++) assert.equal((await signIn(f,member,'Неверный '+i,'192.0.2.'+(10+i),chrome(131))).status,401);
    assert.equal((await signIn(f,viewer,'Неверный','203.0.113.102',chrome(130))).status,401);
    for (let i=1;i<=3;i++) assert.equal((await signIn(f,viewer,'Ещё неверный '+i,'203.0.113.102',chrome(130))).status,401);
    assert.equal((await signIn(f,viewer,password,'203.0.113.102',chrome(130))).status,200);
    assert.equal((await signIn(f,member,password,'192.0.2.14',chrome(131))).status,200);
    await feed(f,mark!.position,signInEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const found = await alertsOf(f,'suspiciousLogin');
  const risky = found.filter(alert=>alert.evidence.factors?.includes('afterFailures'));
  assert.equal(risky.length,1,'a sign-in after failures alerts only together with a new network');
  assert.equal(risky[0]!.targetId,f.member.id);
  assert.deepEqual(risky[0]!.evidence.factors,['newNetwork','afterFailures']);
  assert.equal(risky[0]!.severity,'medium');
});
