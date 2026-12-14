import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardData, Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { perfStatsModes } from './perf-stats';

test('dashboard with six widgets on 50,000 issues stays under 500 ms p95 with and without ANALYZE', async t => {
  const f = await issueFixture(t);
  const sample = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить процедуру возврата', labels: ['возврат'], assigneeId: f.member.id,
  }), 201);
  const tables = ['issues', 'issue_history', 'issue_comments'];
  for (const table of tables) await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await f.db.pool.query(`ANALYZE ${tables.join(', ')}`);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id,labels,created_at,updated_at,resolved_at)
    SELECT i.project_id,n,i.type_id,s.ids[1 + n%3],p.ids[1 + n%3],
      (ARRAY['Проверить акт разгрузки маршрута','Сверить возврат оплаты','Уточнить окно получения'])[1+n%3] || ' №' || n,
      i.author_id,CASE WHEN n%3=0 THEN i.assignee_id END,
      CASE WHEN n%7=0 THEN '{}' ELSE ARRAY[(ARRAY['склад','доставка','возврат','ночная смена'])[1+n%4]] END,
      now()-(n%120+1)*interval '1 day',now()-n*interval '1 second',
      CASE WHEN n%3=0 THEN now()-(n%60)*interval '1 day' END
    FROM issues i CROSS JOIN generate_series(2,50000) n
    CROSS JOIN LATERAL (SELECT array_agg(id ORDER BY category) AS ids FROM issue_statuses WHERE project_id=i.project_id) s
    CROSS JOIN (SELECT array_agg(id ORDER BY name) AS ids FROM issue_priorities) p WHERE i.id=$1`, [sample.id],
  );
  await f.db.pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT id,author_id,'title','"Черновик рейса"',to_jsonb(title),updated_at FROM issues WHERE number%3=0`);
  await f.db.pool.query(`
    INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT id,author_id,'Время доставки подтверждено',updated_at + interval '1 minute' FROM issues WHERE number%11=0`);
  const filter = await response<{ id: string }>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Доставка · все маршруты', q: 'project = SHIP', share: { kind: 'all' },
  }), 201);
  const source = { kind: 'filter', id: filter.id };
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Контроль межскладских маршрутов', columns: 3, share: { kind: 'all' },
    widgets: [
      { kind: 'results', fields: ['key','title','status','assignee','updatedAt'], source: { kind: 'tql', q: 'project = SHIP ORDER BY rank DESC' } },
      { kind: 'distribution', field: 'assignee', chart: 'pie', source },
      { kind: 'createdResolved', days: 90, interval: 'day', source },
      { kind: 'matrix', first: 'status', second: 'labels', source },
      { kind: 'assigned', source: { kind: 'tql', q: 'project = SHIP AND rank >= 1' } },
      { kind: 'activity', source },
    ].map((widget, i) => ({ ...widget, id: randomUUID(), column: i % 3 })),
  }), 201);
  const path = `/dashboards/${dashboard.id}/data`;
  async function sampleRequest() {
    const start = performance.now();
    const packet = await response<DashboardData>(await f.request(f.member, path), 200);
    const elapsed = performance.now() - start;
    assert.equal(packet.widgets.length, 6);
    assert.ok(packet.widgets.every(widget => !widget.error && widget.rows.length));
    assert.equal(packet.widgets[1]?.rows.reduce((sum, row) => sum + Number(row.count), 0), 50_000);
    assert.equal(packet.widgets[0]?.rows[0]?.key, 'SHIP-50000');
    return elapsed;
  }

  for (const mode of perfStatsModes().map((stats) => stats === 'fresh' ? 'fresh statistics' : 'without ANALYZE')) {
    if (mode === 'fresh statistics') await f.db.pool.query(`ANALYZE ${tables.join(', ')}`);
    const cold = await sampleRequest();
    t.diagnostic(`${mode}: initial request ${cold.toFixed(1)} ms`);
    for (let run = 1; run <= 3; run++) {
      const durations: number[] = [];
      for (let i = 0; i < 20; i++) durations.push(await sampleRequest());
      durations.sort((a, b) => a - b);
      const p95 = durations[Math.ceil(durations.length * 0.95) - 1]!;
      t.diagnostic(`${mode} run ${run}: p95 ${p95.toFixed(1)} ms, max ${durations.at(-1)!.toFixed(1)} ms (20 requests)`);
      assert.ok(p95 < 500, `${mode} run ${run}: ${p95} ms`);
    }
  }
});
