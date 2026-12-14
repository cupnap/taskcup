import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page, Project } from '@taskcup/shared';
import { hashPassword } from '../src/modules/users';
import { sessionCookie, tokenHash } from '../src/core';
import { createTestServer } from './harness';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

for (const mode of perfStatsModes('fresh')) test('list visible projects at 1000 projects and 5000 users within 100ms p95' + ' (' + mode + ' statistics)', async () => {
  const { db, base, close } = await createTestServer();
  try {
    const tables = ['users', 'projects', 'project_members'];
    await disablePerfAutoAnalyze(db.pool, tables);
    const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
    await db.pool.query(
      `INSERT INTO users(email,name,password_hash)
       SELECT 'perf-'||i||'@example.test', 'Участник '||i, $1 FROM generate_series(1,5000) AS i`,
      [passwordHash],
    );
    const actor = (
      await db.pool.query<{ id: string }>(
        "SELECT id FROM users WHERE email='perf-137@example.test'",
      )
    ).rows[0]!;
    const token = randomBytes(32).toString('hex');
    await db.pool.query(
      "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
      [actor.id, tokenHash(token)],
    );
    const headers = { cookie: sessionCookie + '=' + token };
    const request = (cursor?: string) =>
      fetch(base + '/projects?limit=50' + (cursor ? '&cursor=' + cursor : ''), {
        headers,
      });
    assert.equal(
      (await request()).status,
      200,
      'project list is available to a signed-in member',
    );
    await db.pool.query(`INSERT INTO projects(key,name,description,lead_id)
      SELECT 'P'||i, 'Проект '||i, repeat('Внутренние сервисы. ',8), u.id
      FROM generate_series(1,1000) i JOIN users u ON u.email='perf-'||i||'@example.test'`);
    // Three teams per person, with a different lead in every project.
    await db.pool.query(`INSERT INTO project_members(project_id,user_id,role)
      SELECT p.id, u.id, CASE WHEN p.lead_id=u.id THEN 'admin'
        WHEN delta=97 THEN 'viewer' ELSE 'member' END
      FROM generate_series(1,5000) i
      CROSS JOIN unnest(ARRAY[0,7,97]) delta
      JOIN users u ON true
      JOIN projects p ON true
      WHERE u.email='perf-'||i||'@example.test' AND p.key='P'||(1+(i-1+delta)%1000)`);
    // The portfolio reviewer also follows 100 projects and uses several pages.
    await db.pool.query(
      `INSERT INTO project_members(project_id,user_id,role)
      SELECT id,$1,'viewer' FROM projects WHERE substring(key FROM 2)::int % 10=0
      ON CONFLICT (project_id,user_id) DO NOTHING`,
      [actor.id],
    );
    const participants = await db.pool.query<{ users: number }>(
      "SELECT count(DISTINCT m.user_id)::int AS users FROM project_members m JOIN users u ON u.id=m.user_id WHERE u.status='active'",
    );
    assert.equal(
      participants.rows[0]?.users,
      5000,
      '5000 active users belong to at least one project',
    );
    await analyzePerfTables(db.pool, mode, tables);
    const expected = new Set(['P137', 'P144', 'P234', ...Array.from({length: 100}, (_, i) => 'P' + (10 * (i + 1)))]);
    const failures: string[] = [];
    for (let run = 1; run <= 3; run++) {
      const samples: number[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let i = 0; i < 110; i++) {
        const start = performance.now();
        const response = await request(cursor);
        assert.equal(response.status, 200);
        const page = (await response.json()) as Page<Project>;
        const elapsed = performance.now() - start;
        assert.ok(page.items.length > 0 && page.items.length <= 50);
        if (!cursor) assert.equal(page.items.length, 50);
        for (const project of page.items) {
          assert.ok(project.actions.includes('project.view'));
          assert.ok(!seen.has(project.key), 'duplicate key across pages: ' + project.key);
          seen.add(project.key);
        }
        cursor = page.nextCursor ?? undefined;
        if (!cursor) {
          assert.deepEqual(seen, expected);
          seen.clear();
        }
        if (i >= 10) samples.push(elapsed);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.ceil(0.95 * samples.length) - 1]!;
      const measure = mode + ' run ' + run + ' p95=' + p95.toFixed(2) + ' ms';
      console.log(measure + ', measured=' + samples.length + ', warmup=10, users=5000, projects=1000');
      if (p95 >= 100) failures.push(measure);
    }
    assert.deepEqual(failures, [], 'p95 must be below 100ms');
  } finally {
    await close();
  }
});
