import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { IssueSummary, Page } from '@taskcup/shared';
import { AccessService, tokenHash } from '../src/core';
import { createTestServer } from './harness';
import { perfIssues, perfProject } from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

for (const mode of perfStatsModes('fresh')) test('cached permission and secured first page meet their budgets in three independent databases' + ' (' + mode + ' statistics)', async (t) => {
  for (let run = 1; run <= 3; run++)
    await t.test('sample ' + run, async (t) => {
      const f = await createTestServer(undefined, perfIssues('PERF', 50_000));
      try {
        const tables = ['issues'];
        await disablePerfAutoAnalyze(f.db.pool, tables);
        const project = await perfProject(f.db.pool, 'PERF');
        await f.db.pool.query(
          `WITH levels AS (
        INSERT INTO permission_levels(project_id,name,principals) VALUES
        ($1,'Для руководителя',ARRAY['role:admin']),($1,'Юридическая служба',ARRAY[]::text[]) RETURNING id,name
      ) UPDATE issues SET security_level_id=l.id FROM levels l WHERE project_id=$1 AND
        (number%2=0)=(l.name='Юридическая служба')`,
          [project.id],
        );
        await analyzePerfTables(f.db.pool, mode, tables);
        const token = randomBytes(32).toString('hex');
        const cookie = 'taskcup_session=' + token;
        await f.db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
          [project.ownerId, tokenHash(token)],
        );
        const access = f.app.get(AccessService);
        const actor = (await access.authenticate(cookie))!;
        const scope = { projectId: project.id };
        assert.ok(await access.can(actor, 'issue.view', scope));
        const start = performance.now();
        for (let n = 0; n < 10000; n++)
          assert.ok(await access.can(actor, 'issue.view', scope));
        const cached = (performance.now() - start) / 10000;
        const samples = [];
        for (let n = 0; n < 45; n++) {
          const before = performance.now();
          const res = await fetch(
            f.base + '/projects/' + project.id + '/issues?limit=50',
            { headers: { cookie } },
          );
          const page = (await res.json()) as Page<IssueSummary>;
          assert.equal(res.status, 200);
          assert.deepEqual(
            page.items.map((i) => i.number),
            Array.from({ length: 50 }, (_, i) => 49999 - i * 2),
          );
          assert.ok(page.nextCursor);
          if (n >= 5) samples.push(performance.now() - before);
        }
        const p95 = samples.sort((a, b) => a - b)[
          Math.ceil(samples.length * 0.95) - 1
        ]!;
        t.diagnostic(
          `50,000 issues; 40 HTTP samples; page p95 ${p95.toFixed(2)} ms; cached can mean ${cached.toFixed(5)} ms`,
        );
        assert.ok(cached < 1);
        assert.ok(p95 < 150, 'secured first page p95 ' + p95 + ' ms');
      } finally {
        await f.close();
      }
    });
});
