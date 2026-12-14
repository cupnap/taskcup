import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BoardOverview, Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('two issues in the same project and counter bucket can change while the first transaction is open', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  for (let n = 0; n < 34; n++) await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить пломбы контейнера № ' + n,
  }), 201);
  const {rows: [clash]} = await pool.query<{ids: string[]}>(`
    SELECT array_agg(id) AS ids FROM issues WHERE project_id=$1
    GROUP BY hashtextextended(id::text,4170) & 31 HAVING count(*)>=2 LIMIT 1`, [f.main.id]);
  assert.ok(clash);
  const {rows: [board]} = await pool.query<{id: string}>("SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'", [f.main.id]);
  const label = 'принято на складе';
  const count = async () => {
    const overview = await response<BoardOverview>(await f.request(f.admin,
      '/boards/' + board!.id + '/overview?label=' + encodeURIComponent(label)), 200);
    return overview.backlog.find(({sprintId}) => sprintId === null)?.count;
  };
  const writer = await pool.connect();
  const concurrent = await pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE issues SET labels=ARRAY[$2] WHERE id=$1', [clash.ids[0], label]);
    await concurrent.query('BEGIN');
    await concurrent.query("SET LOCAL lock_timeout='500ms'");
    await concurrent.query('UPDATE issues SET labels=ARRAY[$2] WHERE id=$1', [clash.ids[1], label]);
    await concurrent.query('COMMIT');
    assert.equal(await count(), 1, 'only committed deltas are visible to a reader');
    await writer.query('ROLLBACK');
    assert.equal(await count(), 1, 'rollback preserves the independent committed change');
    await writer.query('UPDATE issues SET labels=ARRAY[$2] WHERE id=$1', [clash.ids[0], label]);
    assert.equal(await count(), 2);
  } finally {
    await writer.query('ROLLBACK');
    await concurrent.query('ROLLBACK');
    writer.release(true);
    concurrent.release(true);
  }
});
