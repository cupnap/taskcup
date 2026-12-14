import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AccessService, compactIssueRowsBackfill, visibleDocumentIssueRows, visibleIssues, visibleSearchIssues} from '../src/core';
import {isolateBackfillReadiness, observeCompletedBackfill} from '../src/core/backfill-readiness';
import {issueFixture} from './issues-fixture';

// A visibility source is selected as `i.*` and filtered by name. A projection that adds a column next to
// `alias.*` breaks every caller once a migration gives the projected table a column of the same name.
test('every issue visibility source exposes each column once and resolves the shared issue columns', async t => {
  const f = await issueFixture(t);
  const created = await f.request(f.admin, f.list, 'POST', {title: 'Сверить остатки склада после инвентаризации'});
  assert.equal(created.status, 201, await created.clone().text());
  isolateBackfillReadiness();
  observeCompletedBackfill(compactIssueRowsBackfill);
  const access = f.app.get(AccessService);
  const sources = [];
  for (const person of [f.admin, f.member, f.outsider]) {
    const actor = {id: person.id, sysadmin: false, sessionId: ''};
    for (const heap of [undefined, true, false]) {
      for (const includeDeleted of [false, true])
        for (const rows of ['issues', 'query_document_issue_rows'] as const)
          for (const populated of [false, true])
            sources.push(['default ' + [rows, heap, includeDeleted, populated].join(' '),
              access.defaultVisibleIssues(actor, includeDeleted, heap, rows, populated)] as const);
      sources.push(['registered ' + heap, visibleIssues(access, actor, false, heap)] as const);
      sources.push(['search ' + heap, visibleSearchIssues(access, actor, heap)] as const);
      const compact = visibleDocumentIssueRows(access, actor, heap);
      assert.ok(compact, 'compact rows are ready');
      sources.push(['compact ' + heap, compact] as const);
    }
  }
  for (const [label, source] of sources) {
    const {fields} = await f.db.pool.query(`SELECT i.* FROM (${source.sql}) i LIMIT 0`, [...source.values]);
    const names = fields.map(({name}) => name);
    assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), [], label);
    const {rows} = await f.db.pool.query<{number: number}>(
      `SELECT i.id,i.project_id,i.number,i.deleted_at,i.archived_at FROM (${source.sql}) i ORDER BY i.number`, [...source.values]);
    assert.ok(rows.every(({number}) => Number.isInteger(number)), label);
  }
});
