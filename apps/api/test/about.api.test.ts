import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {About, AboutSystem} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('the installed version is visible after sign-in and system details only to administrators', async t => {
  const previous = {version:process.env.TASKCUP_RELEASE_VERSION,date:process.env.TASKCUP_RELEASE_DATE};
  const restore = (name:string,value?:string) => { if (value===undefined) delete process.env[name]; else process.env[name]=value; };
  t.after(()=>{
    restore('TASKCUP_RELEASE_VERSION',previous.version);
    restore('TASKCUP_RELEASE_DATE',previous.date);
  });
  process.env.TASKCUP_RELEASE_VERSION = '2.7.1';
  process.env.TASKCUP_RELEASE_DATE = '2027-01-01T12:00:00+03:00';
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);

  for (const path of ['/about','/admin/about']) {
    const anonymous = await fetch(f.base+path);
    assert.equal(anonymous.status,401);
    assert.ok(!(await anonymous.text()).includes('2.7.1'));
  }
  assert.deepEqual(await response<About>(await f.request(f.viewer,'/about'),200),
    {version:'2.7.1',releasedAt:'2027-01-01T09:00:00.000Z'});
  await rejected(await f.request(f.viewer,'/admin/about'),403,'FORBIDDEN');

  const system = await response<AboutSystem>(await f.request(f.admin,'/admin/about'),200);
  assert.deepEqual(system.servers,[{version:'2.7.1',state:'ready'}]);
  assert.equal(system.database.major,17);
  assert.ok(Date.parse(system.database.updatedAt!)>0);

  restore('TASKCUP_RELEASE_VERSION');
  restore('TASKCUP_RELEASE_DATE');
  assert.deepEqual(await response<About>(await f.request(f.viewer,'/about'),200),{version:null,releasedAt:null});
});
