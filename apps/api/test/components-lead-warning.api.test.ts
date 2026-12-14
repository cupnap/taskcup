import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, Page, ProjectComponent} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('component lead default saves with warning and catalogue recomputes it when assignment permission changes', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/components';
  const noPermission = {name: 'Ночные маршруты', defaultAssignee: 'componentLead', leadId: f.viewer.id};
  await rejected(await f.request(f.viewer, path, 'POST', noPermission), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path, 'POST', noPermission), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path, 'POST', {...noPermission, leadId: 'не UUID'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'POST', {...noPermission, leadId: null}), 400, 'INVALID_INPUT');
  const component = await response<ProjectComponent>(await f.request(f.admin, path, 'POST', noPermission), 201);
  assert.equal(component.leadId, f.viewer.id);
  assert.equal(component.defaultAssignee, 'componentLead');
  assert.equal(component.leadUnassignable, true);

  const eligible = await response<ProjectComponent>(await f.request(f.admin, path, 'POST', {
    name: 'Резерв доставки', leadId: f.member.id, defaultAssignee: 'componentLead',
  }), 201);
  assert.equal(eligible.leadUnassignable, false);
  const catalogue = async () => (await response<Page<ProjectComponent>>(await f.request(f.viewer, path), 200)).items
    .map(({id, leadUnassignable}) => [id, leadUnassignable]);
  assert.deepEqual(await catalogue(), [[component.id, true], [eligible.id, false]]);

  // Swap assignment eligibility while the component settings stay in place.
  await f.db.pool.query(`UPDATE permission_rules
    SET principals=array_append(array_remove(principals,'role:member'),'role:viewer') WHERE action='issue.assignable'`);
  assert.deepEqual(await catalogue(), [[component.id, false], [eligible.id, true]]);
  const detail = await response<ProjectComponent>(await f.request(f.viewer, path + '/' + eligible.id), 200);
  assert.equal(detail.leadUnassignable, true);
  const update = await response<ProjectComponent>(await f.request(f.admin, path + '/' + component.id, 'PATCH', {
    leadId: f.member.id,
  }), 200);
  assert.equal(update.leadId, f.member.id);
  assert.equal(update.leadUnassignable, true);

  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Уточнить погрузку в третью смену', extensions: {components: [component.id]},
  }), 201);
  assert.equal(issue.assigneeId, null);
});
