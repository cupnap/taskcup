import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldKind, CustomFieldOption, IssueStatus, IssueSummary, Page, WorkflowScheme} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {customFieldStorage} from '../src/modules/customfields';
import {createTestServer} from './harness';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

async function p95(run: (sample: number) => Promise<void>) {
  const times: number[] = [];
  for (let sample = 0; sample < 110; sample++) {
    const start = performance.now();
    await run(sample);
    if (sample >= 10) times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[94]!;
}
for (const mode of perfStatsModes('fresh')) test('50,000 issues with ten populated custom fields meet HTTP latency budgets' + ' (' + mode + ' statistics)', async (t) => {
  for (let run = 1; run <= 3; run++)
    await t.test('sample set ' + run, async () => {
      const {db, base, close} = await createTestServer(undefined, perfIssues('PERF', 50_000));
      try {
        const tables = ['issues', 'customfield_values'];
        await disablePerfAutoAnalyze(db.pool, tables);
        const project = await perfProject(db.pool, 'PERF');
        const queues = ['Обычная', 'Срочная'].map((name) => ({id: randomUUID(), name}));
        const zones = ['Центр', 'Юг', 'Восток'].map((name) => ({id: randomUUID(), name}));
        const fields: {name: string; kind: CustomFieldKind; sql: string; options?: CustomFieldOption[]}[] = [
          {name: 'Номер накладной', kind: 'number', sql: 'number'},
          {name: 'Код отправления', kind: 'text', sql: "'МСК-' || number"},
          {
            name: 'Условия приёмки',
            kind: 'textarea',
            sql: "repeat('Сверить маркировку и комплектность. ', 1 + number % 12)",
          },
          {name: 'Плановая дата', kind: 'date', sql: "date '2026-11-01' + number % 60"},
          {name: 'Начало смены', kind: 'datetime', sql: 'created_at'},
          {
            name: 'Очередь доставки',
            kind: 'select',
            options: queues,
            sql: `CASE WHEN number%4=0 THEN '${queues[1]!.id}' ELSE '${queues[0]!.id}' END`,
          },
          {
            name: 'Зоны обслуживания',
            kind: 'multiselect',
            options: zones,
            sql: `CASE WHEN number%3=0 THEN ARRAY['${zones[1]!.id}','${zones[0]!.id}'] ELSE ARRAY['${zones[2]!.id}'] END`,
          },
          {name: 'Координатор', kind: 'user', sql: 'author_id'},
          {name: 'Теги маршрута', kind: 'labels', sql: "ARRAY['приёмка', 'склад-' || (number%24)]"},
          {name: 'Карточка договора', kind: 'url', sql: "'https://example.test/contracts/' || number"},
        ];
        const fieldIds = new Map<CustomFieldKind, string>();
        for (const field of fields) {
          const {
            rows: [definition],
          } = await db.pool.query<{id: string}>(
            'INSERT INTO customfield_definitions(owner_project_id,name,kind,options) VALUES($1,$2,$3,$4) RETURNING id',
            [project.id, field.name, field.kind, JSON.stringify(field.options ?? [])],
          );
          fieldIds.set(field.kind, definition!.id);
          const inserted = await db.pool.query(
            `INSERT INTO customfield_values(issue_id,field_id,value,${customFieldStorage[field.kind].column})
             SELECT id,$2,to_jsonb(val),val FROM (SELECT id,${field.sql} AS val FROM issues WHERE project_id=$1) sample`,
            [project.id, definition!.id],
          );
          assert.equal(inserted.rowCount, 50000);
        }
        const {
          rows: [state],
        } = await db.pool.query<{live: WorkflowScheme}>(
          'SELECT live FROM workflow_schemes WHERE project_id=$1',
          [project.id],
        );
        for (const edge of state!.live.workflows[0]!.transitions) {
          edge.onlyAuthor = true;
          edge.permission = 'issue.transition';
        }
        await db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [
          project.id,
          state!.live,
        ]);
        await analyzePerfTables(db.pool, mode, tables);
        const token = randomBytes(32).toString('hex');
        await db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
          [project.ownerId, tokenHash(token)],
        );
        const headers = {cookie: sessionCookie + '=' + token};
        const list = await p95(async () => {
          const result = await fetch(base + '/projects/' + project.id + '/issues?limit=50', {headers});
          assert.equal(result.status, 200);
          const page = (await result.json()) as Page<IssueSummary>;
          assert.equal(page.items.length, 50);
          assert.ok(page.nextCursor);
          for (const issue of page.items) {
            const fields = issue.extensions?.customFields as Record<string, unknown> | undefined;
            assert.equal(Object.keys(fields ?? {}).length, 10, 'all ten stored fields must be presented');
            assert.equal(fields![fieldIds.get('number')!], issue.number);
          }
        });
        const transitions = await p95(async (sample) => {
          const key = project.key + '-' + (1 + sample * 449);
          const result = await fetch(base + '/issues/' + key + '/transitions', {headers});
          assert.equal(result.status, 200);
          assert.equal(((await result.json()) as IssueStatus[]).length, 2);
        });
        t.diagnostic(
          `run ${run}, 50,000 × 10, HTTP p95 (100 samples after 10 warmups): transitions ${transitions.toFixed(2)} ms, page ${list.toFixed(2)} ms`,
        );
        assert.ok(transitions < 20);
        assert.ok(list < 150);
      } finally {
        await close();
      }
    });
});
