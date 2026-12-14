import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,OfflineLease} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('creation snapshots are restricted to permitted non-confidential projects and issues',async t=>{
  const f = await issueFixture(t);
  const path = '/pwa/offline-lease';
  const create = (title:string) => f.request(f.admin,f.list,'POST',{title}).then(result=>response<Issue>(result,201));
  const issue = await create('Подготовить комплект ведомостей для склада');
  const get = (actor:typeof f.admin) => f.request(actor,path+'?creation=1&issues='+issue.id).then(result=>response<OfflineLease>(result,200));

  await response(await f.request(f.member, '/profile', 'PATCH', {language:'es'}), 200);
  const allowed = await get(f.member);
  assert.equal(allowed.language, 'es');
  assert.equal(allowed.issues[0]?.status, 'Por hacer');
  assert.ok(allowed.creationProjectIds?.includes(f.main.id));
  assert.deepEqual(allowed.issues.map(({id,projectId,hierarchyLevel})=>({id,projectId,hierarchyLevel})),
    [{id:issue.id,projectId:f.main.id,hierarchyLevel:0}]);
  for (const actor of [f.viewer,f.outsider]) {
    const restricted = await get(actor);
    assert.ok(Array.isArray(restricted.creationProjectIds));
    assert.ok(!restricted.creationProjectIds.includes(f.main.id));
  }

  await f.db.pool.query("UPDATE projects SET classification='confidential' WHERE id=$1",[f.main.id]);
  const confidential = await get(f.admin);
  assert.ok(!confidential.creationProjectIds?.includes(f.main.id));
  assert.deepEqual(confidential.issues,[]);
  await f.db.pool.query('UPDATE projects SET classification=NULL,archived=true WHERE id=$1',[f.main.id]);
  const archived = await get(f.admin);
  assert.ok(!archived.creationProjectIds?.includes(f.main.id));
  assert.deepEqual(archived.issues,[]);

  const invalid = await f.request(f.member,path+'?creation=мусор');
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).error.code,'INVALID_INPUT');
});
