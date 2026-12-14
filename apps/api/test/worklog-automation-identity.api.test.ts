import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {QueryService} from '../src/modules/query';
import {issueFixture, response} from './issues-fixture';

test('automation evaluates currentUser worklog authors under the rule actor while checking restricted entries for both principals', async t => {
  const f = await issueFixture(t);
  const queries = f.app.get(QueryService);
  const actor = {id: f.member.id, sessionId: '', sysadmin: false};
  const owner = {id: f.admin.id, sessionId: '', sysadmin: false};
  const visible = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверка груза на перроне'}), 201);
  const restricted = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сопроводительные документы'}), 201);
  for (const issue of [visible, restricted]) {
    await response(await f.request(f.member, '/issues/' + issue.key + '/worklogs', 'POST', {
      seconds: 1800, startedAt: '2026-10-20T08:00:00Z', comment: 'Сверка с описью', adjustment: {mode: 'leave'},
      ...(issue === restricted && {visibility: {kind: 'role', id: 'member'}}),
    }), 201);
  }
  const matched = await f.db.transaction(tx => queries.matchingIssues(tx.client, actor,
    'worklogAuthor = currentUser()', [f.main.id], null, 20, owner));
  assert.deepEqual(matched, [visible.id]);
});
