import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {IssueExportJob as Job} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {awaitExportJob, exportJobsPath} from './export-job-fixture';
import {issueFixture, response} from './issues-fixture';

// Run in a fresh test process so large export fixtures and their heap
// allocations do not affect this cross-owner scenario.
test('an XLSX for one owner finishes within 1.5 s during another owner’s 20k PDF assembly', async t => {
  const f = await issueFixture(t);
  await seedPerfIssues(f.db.pool, 'BULKA', 20_000, {analyze: true});
  await f.db.pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key='BULKA'", [f.viewer.id]);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Сверить накладную'}), 201);
  const big = await response<Job>(await f.request(f.viewer, exportJobsPath, 'POST', {format: 'pdf', q: 'project = BULKA ORDER BY key'}), 202);
  const assembling = () => f.db.pool.query("SELECT FROM issue_export_jobs WHERE id=$1 AND assembly_id IS NOT NULL AND state='running'", [big.id]);
  const until = performance.now() + 30_000;
  while (!(await assembling()).rowCount) {
    assert.ok(performance.now() < until, 'PDF started assembling');
    await delay(20);
  }
  const start = performance.now();
  const queued = await response<Job>(await f.request(f.member, exportJobsPath, 'POST', {format: 'xlsx', q: 'project = SHIP'}), 202);
  const small = await awaitExportJob(f, f.member, queued);
  const elapsed = performance.now() - start;
  assert.equal(small.state, 'completed', small.errorCode ?? undefined);
  console.log('XLSX during PDF assembly', elapsed.toFixed(0), 'ms');
  assert.ok(elapsed < 1500, 'XLSX finished in ' + elapsed.toFixed(0) + ' ms');
  assert.equal((await assembling()).rowCount, 1, 'XLSX completed while the PDF was still assembling');
  assert.equal((await awaitExportJob(f, f.viewer, big)).state, 'completed');
});
