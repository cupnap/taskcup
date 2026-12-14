import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';

test('the visibility functions behind every issue scan allow parallel plans', async t => {
  const {db} = await issueFixture(t);
  const {rows} = await db.pool.query<{proname: string; proparallel: string}>(
    `SELECT proname, proparallel FROM pg_proc
     WHERE proname IN ('permission_subjects','service_account_in_project','assigned_service_account_in_project') ORDER BY proname`,
  );
  assert.deepEqual(rows.map(row => row.proname), ['assigned_service_account_in_project', 'permission_subjects', 'service_account_in_project']);
  assert.deepEqual(rows.map(row => row.proparallel), ['s', 's', 's']);
});
