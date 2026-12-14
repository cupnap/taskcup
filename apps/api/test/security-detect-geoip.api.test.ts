import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {
  alertsOf,chrome,feed,password,pauseConsumer,securityAdmin,signIn,trustForwardedAddresses,withPassword,
} from './fixtures/security-detect';
import {mmdb} from './fixtures/mmdb';
import {issueFixture,response} from './issues-fixture';

const place = (country:string,asn:number,latitude:number,longitude:number) => ({
  country:{iso_code:country},location:{latitude:{double:latitude},longitude:{double:longitude}},autonomous_system_number:asn,
});

test('C with an administrator GeoIP database, a new country, a new network operator and impossible travel raise the risk',async t=>{
  trustForwardedAddresses(t);
  const folder = await mkdtemp(join(tmpdir(),'taskcup-geoip-'));
  t.after(()=>rm(folder,{recursive:true}));
  const path = join(folder,'city.mmdb');
  await writeFile(path,mmdb([
    {network:'203.0.113.0',bits:24,record:place('ES',3352,40.4168,-3.7038)},
    {network:'198.51.100.0',bits:24,record:place('US',7018,40.7128,-74.006)},
    {network:'192.0.2.0',bits:24,record:place('ES',12479,39.8628,-4.0273)},
  ]));
  const original = process.env.SECURITY_DETECT_GEOIP_DB;
  t.after(()=>{ if (original===undefined) delete process.env.SECURITY_DETECT_GEOIP_DB; else process.env.SECURITY_DETECT_GEOIP_DB=original; });
  const f = await issueFixture(t);
  await securityAdmin(f);
  await f.db.pool.query('UPDATE account_security_policy SET captcha_after=0');
  assert.equal((await response<{geoip:boolean}>(await f.request(f.admin,'/admin/security-detect/capabilities'),200)).geoip,false);
  process.env.SECURITY_DETECT_GEOIP_DB = path;
  assert.equal((await response<{geoip:boolean}>(await f.request(f.admin,'/admin/security-detect/capabilities'),200)).geoip,true);
  const [traveler,local] = [await withPassword(f,f.member.id),await withPassword(f,f.viewer.id)];
  const paused = await pauseConsumer(f,'security-detect.correlate');
  try {
    const statuses = [
      await signIn(f,traveler,password,'203.0.113.10',chrome(131)),
      await signIn(f,traveler,password,'198.51.100.20',chrome(131)),
      await signIn(f,local,password,'203.0.113.11',chrome(131)),
      await signIn(f,local,password,'192.0.2.12',chrome(131)),
    ].map(r=>r.status);
    assert.deepEqual(statuses,[200,200,200,200]);
    await feed(f,paused.mark,['security-detect.sign-in'],f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const found = await alertsOf(f,'suspiciousLogin');
  assert.equal(found.length,1,'another city and operator within the same country stay below the threshold');
  assert.deepEqual([found[0]!.targetId,found[0]!.severity,found[0]!.evidence.factors],
    [f.member.id,'high',['newNetwork','newCountry','newAsn','impossibleTravel']]);
});
