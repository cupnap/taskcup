// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {approvalPlanDataset, approvalPlanFixture} from './approval-plans-fixture';
import {addGroup, configure, crowd, until} from './approval-common';
import {assertNoLargeSeqScan, captureApprovalPlanQueries, planBuffers, planNodes} from './business-plan-assertions';

const largeTables = ['issues', 'workflow_approval_rounds', 'workflow_approval_people', 'notification_changes', 'notifications'];
const recipients = (text: string) => text.includes('ORDER BY a.round_id,a.user_id LIMIT $6');
const delivered = (text: string) => text.includes('FROM notification_changes WHERE event_id=$1 AND user_id=person.id');

for (const mode of ['stale', 'fresh'] as const) {
  test(`a 5000-person approval notice reads each portion through the participant key (${mode})`, {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, approvalPlanDataset);
    await approvalPlanFixture(f, mode);
    // A project of its own: republishing the dataset project would rebuild its 200 000 rounds.
    const project = await f.project('NOTE');
    const {pool} = f.db;
    await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    const people = await crowd(f, 5000, 'Кладовщик');
    await pool.query(`INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'viewer' FROM unnest($2::uuid[]) id`,
      [project.id, people]);
    const warehouse = await addGroup(f, 'Весь склад', people);
    const {review} = await configure({...f, main: project} as typeof f,
      {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}, requiredApprovals: 2});
    const notified = async () => (await pool.query<{n: number}>(`SELECT count(*)::int AS n FROM notification_changes
      WHERE user_id=ANY($1::uuid[]) AND changes @> '[{"fields":["approvalRequested"]}]'`, [people])).rows[0]!.n;
    const {queries} = await captureApprovalPlanQueries(async () => {
      await response<Issue>(await f.request(f.admin, `/projects/${project.id}/issues`, 'POST',
        {title: 'Инвентаризация центрального склада', statusId: review.id}), 201);
      assert.equal(await until(async () => await notified() === 5000, 300_000, 250), true);
    }, text => recipients(text) || delivered(text));
    const portions = queries.filter(({text, plan}) => recipients(text) && plan);
    assert.ok(portions.length >= 10, 'one recipient read per portion of 500');
    for (const {plan} of portions) {
      assertNoLargeSeqScan(plan!, largeTables);
      const scans = planNodes(plan!).filter(node => node['Index Name']?.startsWith('workflow_approval_people'));
      assert.deepEqual([...new Set(scans.map(node => node['Index Name']))], ['workflow_approval_people_pkey']);
      for (const scan of scans) assert.ok(scan['Actual Rows'] * scan['Actual Loops'] <= 5000, 'a portion reads within its round');
      assert.equal(planNodes(plan!).some(node => node['Node Type'] === 'Sort'), false, 'portions follow the key order');
      assert.ok(planBuffers(plan!) < 5000, 'a portion reads its own participants, not the rest of the round');
    }
    t.diagnostic(`${portions.length} portions, buffers per portion ${portions.map(({plan}) => planBuffers(plan!)).join(',')}`);
    const checks = queries.filter(({text, plan}) => delivered(text) && plan);
    assert.ok(checks.length >= 10);
    for (const {plan} of checks) {
      assertNoLargeSeqScan(plan!, largeTables);
      assert.deepEqual([...new Set(planNodes(plan!).flatMap(node => node['Index Name']?.startsWith('notification_changes')
        ? [node['Index Name']] : []))], ['notification_changes_pkey']);
    }
  });
}
