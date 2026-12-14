import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('a published workflow can reuse a retiring status name without losing issue history', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const project = '/projects/' + f.main.id + '/workflow';
  const admin = '/admin/workflow-schemes';
  const {live} = await response<WorkflowState>(await f.request(f.admin, project), 200);
  const {id, version} = await response<{id: string; version: number}>(await f.request(f.admin, admin, 'POST',
    {name: 'Подтверждение доставки', description: '', scheme: live}), 201);
  async function complete(res: Response) {
    const {migrationId} = await response<{migrationId: string}>(res, 202);
    for (let attempt = 0; attempt < 120; attempt++) {
      const state = await response<{state: string}>(await f.request(f.admin, admin + '/migrations/' + migrationId), 200);
      assert.notEqual(state.state, 'failed');
      if (state.state === 'completed') return;
      await delay(50);
    }
    assert.fail('Migration did not complete');
  }
  await complete(await f.request(f.admin, project + '/scheme', 'PUT', {schemeId: id}));
  const [target, old] = live.statuses;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Уточнить время отгрузки', statusId: old!.id}), 201);
  const names = {before: target!.name, after: old!.name};
  target!.name = names.after;
  live.statuses = live.statuses.filter(status => status.id !== old!.id);
  for (const flow of live.workflows) {
    flow.statusIds = flow.statusIds.filter(status => status !== old!.id);
    flow.transitions = flow.transitions.filter(edge => edge.to !== old!.id);
  }
  const draft = await response<{version: number}>(await f.request(f.admin, admin + '/' + id + '/draft', 'PUT',
    {version, scheme: live}), 200);
  await complete(await f.request(f.admin, admin + '/' + id + '/publish', 'POST',
    {version: draft.version, moves: {[old!.id]: target!.id}}));
  const updated = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(updated.statusId, target!.id);
  assert.equal(updated.status.name, names.after);
  const {rows: originals} = await f.db.pool.query<{id: string; name: string}>(
    'SELECT id,name FROM workflow_retired_statuses WHERE id=ANY($1::uuid[])',
    [[old!.id, target!.id]],
  );
  assert.deepEqual(new Map(originals.map(status => [status.id, status.name])),
    new Map([[old!.id, names.after], [target!.id, names.before]]));
});
