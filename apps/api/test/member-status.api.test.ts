import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RosterMember, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('roster and candidate data mark inactive members while denying assignments to them', async (t) => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const people = project + '/members';
  const candidates = project + '/candidates?q=' + encodeURIComponent('Карандашей');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  const roster = await response<Page<RosterMember>>(await f.request(f.viewer, people), 200);
  assert.equal(roster.items.find(({userId}) => userId === f.member.id)?.active, false);
  assert.equal(roster.items.find(({userId}) => userId === f.admin.id)?.active, true);
  const choices = await response<Page<{id: string; name: string; active: boolean}>>(await f.request(f.admin, candidates), 200);
  assert.deepEqual(choices.items, [{id: f.member.id, name: 'Ведущий Карандашей', active: false}]);
  await rejected(await f.request(f.outsider, candidates), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, project + '/candidates?limit=мусор'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, people, 'POST', {userId: f.member.id, role: 'admin'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, people, 'POST', {userId: 'мусор', role: 'admin'}), 400, 'INVALID_INPUT');
});
