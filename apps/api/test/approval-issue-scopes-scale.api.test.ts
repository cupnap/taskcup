import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {trackPermissionPeople} from '../src/core/permission-reads';
import {permissionsChanged, withScopedPermissionSnapshot} from '../src/core/permission-snapshot';
import {issueFixture, response} from './issues-fixture';
import {copies} from './approval-common';

test('a 10000-issue security change keeps the scope delta bounded and invalidates only affected issues', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const create = (title: string) => f.request(f.admin, f.list, 'POST', {title}).then(res => response<Issue>(res, 201));
  const untouched = await create('Договор поставки мартовской партии');
  const changed = await create('Закрытые акты сверки');
  await copies(f, changed.id, 9999, 'Акт сверки склада');
  const {rows:[level]} = await pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES ($1,'Финансовая комиссия','{}') RETURNING id`,[f.main.id]);
  // Hold a snapshot of each kind across the same committed write. Both
  // issues are in the same project and have the same initial level.
  const write = async (securityLevel: string | null) => {
    const result = await pool.query(`UPDATE issues SET security_level_id=$2
      WHERE project_id=$1 AND id<>$3`,[f.main.id, securityLevel, untouched.id]);
    assert.equal(result.rowCount, 10000);
  };
  const start = () => pool.query<{epoch:string}>('SELECT epoch::text AS epoch FROM permission_change_epoch')
    .then(({rows}) => rows[0]!.epoch);
  const check = (issue: Issue, change: () => Promise<unknown>) => f.db.transaction(({client}) =>
    withScopedPermissionSnapshot(client, async () => {
      trackPermissionPeople(client, {issueId:issue.id, projectId:f.main.id}, [f.member.id]);
      await change();
      return issue.key;
    }).catch(error => {
      if (permissionsChanged(error)) return 'stale';
      throw error;
    }));
  const before = await start();
  assert.equal(await check(changed, () => write(level!.id)), 'stale');
  assert.equal(await check(untouched, () => write(null)), untouched.key);
  const {rows:[delta]} = await pool.query<{count:number}>(`
    SELECT count(*)::int AS count FROM permission_scope_changes WHERE epoch>$1`,[before]);
  assert.ok(delta!.count <= 1, `security updates left ${delta!.count} scope rows`);

  await t.test('a savepoint rollback clears the marker and a committed change back still invalidates', async () => {
    const writer = await pool.connect();
    const setLevel = (id: string | null) => writer.query(
      'UPDATE issues SET security_level_id=$2 WHERE id=$1', [changed.id,id]);
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT pg_current_xact_id()'); // The writer predates the reader's snapshot.
      assert.equal(await check(changed,async () => {
        await writer.query('SAVEPOINT before_security_change');
        await setLevel(level!.id);
        await writer.query('ROLLBACK TO SAVEPOINT before_security_change');
        await setLevel(level!.id);
        await setLevel(null);
        await writer.query('COMMIT');
      }), 'stale');
      const after = await start();
      await setLevel(null);
      assert.equal(await start(),after,'a no-op change leaves the marker in place');
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
});
