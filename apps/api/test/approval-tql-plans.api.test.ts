// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';
import {approvalPlanDataset, approvalPlanFixture} from './approval-plans-fixture';
import {assertNoLargeSeqScan, captureApprovalPlanQueries, explainPlan, planBuffers, planNodes} from './business-plan-assertions';

const largeTables = ['issues', 'query_document_issue_rows', 'workflow_approval_search',
  'workflow_approval_rounds', 'workflow_approval_people'];

for (const mode of ['stale', 'fresh'] as const) {
  test(`TQL searches the approver index before checking issue visibility (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, approvalPlanDataset);
    const {rareApprover, visibleKeys, hiddenKeys} = await approvalPlanFixture(f, mode);
    const assigned = visibleKeys.length + hiddenKeys.length;
    assert.equal(assigned, 34);
    const predicate = 'approver = currentUser() AND approvalStatus = pending';
    for (const [description, q] of [
      ['default sort', predicate],
      ['explicit sort', predicate + ' ORDER BY created DESC'],
    ] as const) {
      await t.test(description, async planTest => {
        const path = '/query/search?' + new URLSearchParams({q, limit: '50'});
        const {result, queries} = await captureApprovalPlanQueries(() => f.request(rareApprover, path));
        const pages = queries.filter(query => query.text.includes('__taskcup_cursor') &&
          query.text.includes('workflow_approval_search'));
        assert.equal(pages.length, 1, 'Expected one SQL page over the approval projection');
        const plan = await explainPlan(f.db.pool, queries, pages[0]!);
        const nodes = planNodes(plan);
        planTest.diagnostic(`Page buffers: ${planBuffers(plan)} for ${assigned} matching rosters`);
        assertNoLargeSeqScan(plan, largeTables);
        assert.ok(nodes.some(node => node['Index Name'] === 'workflow_approval_search_roster'),
          'The approval roster index must drive the page');
        assert.ok(planBuffers(plan) < assigned * 64, 'The page must touch only an issue lookup per matching roster');
        for (const node of nodes) {
          if (node['Node Type'] !== 'Sort') continue;
          assert.ok((node.Plans?.[0]?.['Actual Rows'] ?? Infinity) <= assigned,
            'Sorting sees only the candidates, even when the query needs an exact count');
        }
        const {count, items} = await response<{count: number; items: {key: string}[]}>(result, 200);
        assert.equal(count, visibleKeys.length);
        assert.deepEqual(items.map(item => item.key).sort(), [...visibleKeys].sort());
      });
    }
  });
}
