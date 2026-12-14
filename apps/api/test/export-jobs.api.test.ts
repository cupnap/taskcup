import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {IssueExportJob as Job} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {ExportJobRetention, ExportJobWorker} from '../src/modules/export/job-worker';
import {awaitExportJob as terminal, exportJobsPath as jobs, type ExportFixture as Fixture} from './export-job-fixture';
import {issueFixture, rejected, response} from './issues-fixture';
import {inspectPdf} from './pdf-inspect';

async function paused<T>(f: Fixture, task: () => Promise<T>) {
  const lock = await f.db.pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('export.jobs'))");
    return await task();
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('export.jobs'))");
    lock.release();
  }
}

test('background search export is private, preserves order and notifies the owner with an expiring download', async t => {
  const f = await issueFixture(t);
  for (const title of ['=Согласование платежа', 'Приёмка на складе № 14']) {
    await response(await f.request(f.admin, f.list, 'POST', {title}), 201);
  }
  const job = await response<Job>(await f.request(f.viewer, jobs, 'POST', {
    q: 'project = SHIP ORDER BY key DESC', format: 'csv',
  }), 202);
  const path = jobs + '/' + job.id;
  assert.equal(job.state, 'queued');
  const hidden = await response(await f.request(f.member, path), 404);
  assert.deepEqual(hidden, await response(await f.request(f.member, jobs + '/' + randomUUID()), 404));
  assert.deepEqual(hidden, await response(await f.request(f.member, path + '/file'), 404));
  await response(await f.request(f.member, path, 'DELETE'), 404);
  await response(await f.request(f.viewer, jobs, 'POST', {format: 'not-an-export'}), 400);
  await response(await f.request(f.viewer, jobs, 'POST', {q: 'key ='}), 400);
  await response(await f.request(f.viewer, jobs + '/not-a-job'), 400);

  const result = await terminal(f, f.viewer, job);
  assert.equal(result.state, 'completed');
  assert.equal(result.total, 2);
  assert.equal(result.processed, 2);
  assert.equal(result.downloadUrl, '/api' + path + '/file');
  assert.ok(Date.parse(result.expiresAt!) > Date.now());
  const file = await f.request(f.viewer, path + '/file');
  assert.equal(file.status, 200);
  assert.match(file.headers.get('cache-control') ?? '', /no-store/u);
  assert.equal(await file.text(), "key,title\r\nSHIP-2,Приёмка на складе № 14\r\nSHIP-1,'=Согласование платежа\r\n");
  const inbox = await response<{items: {exportJob?: {downloadUrl: string}}[]}>(await f.request(f.viewer, '/notifications'), 200);
  assert.ok(inbox.items.some(item => item.exportJob?.downloadUrl === result.downloadUrl));
  type Operation = {responses: Record<string, unknown>; 'x-token-scopes': string[]};
  const spec = await response<{paths: Record<string, Record<string, Operation>>}>(await fetch(f.base + '/openapi.json'), 200);
  for (const [route, method, status, scope] of [
    [jobs, 'post', '202', 'write'],
    [jobs, 'get', '200', 'read'],
    [jobs + '/{jobId}', 'delete', '200', 'write'],
    [jobs + '/{jobId}/file', 'get', '200', 'read'],
  ] as const) {
    const endpoint = spec.paths[route]?.[method];
    assert.ok(endpoint?.responses[status], route);
    assert.ok(endpoint['x-token-scopes'].includes(scope), route);
  }

  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  await rejected(await f.request(f.viewer, path + '/file'), 409, 'EXPORT_ACCESS_CHANGED');
  const denied = await response<Job>(await f.request(f.viewer, path), 200);
  assert.equal(denied.errorCode, 'EXPORT_ACCESS_CHANGED');
  assert.equal(denied.downloadUrl, null);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, f.viewer.id]);
  await rejected(await f.request(f.viewer, path + '/file'), 409, 'EXPORT_ACCESS_CHANGED');
});

test('the synchronous limit routes to the configurable job ceiling and jobs obey owner quota, cancellation and fair turns', async t => {
  const previous = process.env.QUERY_EXPORT_MAX_ROWS;
  process.env.QUERY_EXPORT_MAX_ROWS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_EXPORT_MAX_ROWS;
    else process.env.QUERY_EXPORT_MAX_ROWS = previous;
  });
  const f = await issueFixture(t);
  for (const title of ['Отправить ведомость', 'Подтвердить приёмку груза'])
    await response(await f.request(f.admin, f.list, 'POST', {title}), 201);
  const sync = await response<{error: {code: string; details: {backgroundAvailable: boolean}}}>(
    await f.request(f.viewer, '/query/export'), 422,
  );
  assert.equal(sync.error.code, 'TQL_EXPORT_LIMIT');
  assert.equal(sync.error.details.backgroundAvailable, true);

  const enqueue = (owner: Fixture['viewer']) => f.request(owner, jobs, 'POST', {format: 'json'});
  const viewerJobs: Job[] = [];
  let memberJob: Job | undefined;
  await paused(f, async () => {
    for (let i = 0; i < 3; i++) viewerJobs.push(await response<Job>(await enqueue(f.viewer), 202));
    await rejected(await enqueue(f.viewer), 429, 'EXPORT_JOB_LIMIT');
    memberJob = await response<Job>(await enqueue(f.member), 202);
    await rejected(await f.request(f.viewer, jobs + '/' + viewerJobs[0]!.id + '/file'), 409, 'EXPORT_NOT_READY');
    const cancelled = await response<Job>(await f.request(f.viewer, jobs + '/' + viewerJobs[2]!.id, 'DELETE'), 200);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal((await response<Job>(await f.request(f.viewer, jobs + '/' + cancelled.id, 'DELETE'), 200)).state, 'cancelled');
  });
  const finished = await terminal(f, f.member, memberJob!);
  assert.equal(finished.state, 'completed');
  const displayed = await response<{items: Job[]}>(await f.request(f.viewer, jobs + '?limit=3'), 200);
  assert.deepEqual(new Set(displayed.items.map(item => item.id)), new Set(viewerJobs.map(item => item.id)));
  for (const job of viewerJobs.slice(0, 2)) assert.equal((await terminal(f, f.viewer, job)).state, 'completed');
  const {rows} = await f.db.pool.query<{id: string}>(`SELECT payload->>'taskId' AS id FROM outbox_events
    WHERE type='export.job.ready' ORDER BY writer_xid,position`);
  assert.equal(rows[0]?.id, finished.id, 'the owner with a single job receives a turn ahead of a second job for another owner');
  assert.equal(rows.length, 3);

  await f.db.pool.query('UPDATE export_settings SET max_rows=1');
  const rejectedJob = await terminal(f, f.viewer, await response<Job>(await enqueue(f.viewer), 202));
  assert.equal(rejectedJob.state, 'failed');
  assert.equal(rejectedJob.errorCode, 'TQL_EXPORT_LIMIT');
  assert.equal(rejectedJob.downloadUrl, null);
});

test('a revoked queued credential cannot work and changes to a PDF comment preserve the snapshot', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id: string; key: string}>(await f.request(f.admin, f.list, 'POST', {
    title: 'Груз в карантинной зоне', description: 'Сверить температурный журнал салона.',
  }), 201);
  const comment = '/issues/' + issue.key + '/comments';
  await response(await f.request(f.admin, comment, 'POST', {body: 'Накладная осталась у экспедитора.'}), 201);
  const readToken = await response<{secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Чтение ведомости', scopes: ['read'],
  }), 201);
  await rejected(await fetch(f.base + jobs, {
    method: 'POST', headers: {authorization: 'Bearer ' + readToken.secret, 'content-type': 'application/json'},
    body: '{}',
  }), 403, 'FORBIDDEN');
  const credential = await response<{id: string; secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Выгрузка ведомости', scopes: ['write'],
  }), 201);
  const bearer = (target: string, method = 'GET', body?: unknown) => fetch(f.base + target, {
    method, headers: {authorization: 'Bearer ' + credential.secret, 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let revoked: Job | undefined;
  await paused(f, async () => {
    revoked = await response<Job>(await bearer(jobs, 'POST', {q: 'project = SHIP'}), 202);
    await response(await bearer(jobs + '/' + revoked.id), 200);
    await response(await f.request(f.viewer, '/profile/tokens/' + credential.id, 'DELETE'), 204);
    await rejected(await bearer(jobs + '/' + revoked.id), 401, 'UNAUTHENTICATED');
  });
  const failed = await terminal(f, f.viewer, revoked!);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.errorCode, 'UNAUTHENTICATED');
  assert.equal(failed.processed, 0);

  const pdf = await terminal(f, f.viewer, await response<Job>(await f.request(f.viewer, jobs, 'POST', {
    fields: 'all', format: 'pdf-details',
  }), 202));
  assert.equal(pdf.state, 'completed', pdf.errorCode ?? undefined);
  const downloaded = await f.request(f.viewer, jobs + '/' + pdf.id + '/file');
  assert.equal(downloaded.status, 200);
  const bytes = Buffer.from(await downloaded.arrayBuffer());
  const pages = await inspectPdf(bytes);
  assert.ok(pages.flatMap(page => page.text).some(item => item.value.includes('Груз в карантинной зоне')));
  await f.db.pool.query(`UPDATE issue_comments SET body='Содержимое удалено',body_doc=NULL
    WHERE issue_id=$1`, [issue.id]);
  const updated = await f.request(f.viewer, jobs + '/' + pdf.id + '/file');
  assert.equal(updated.status, 200);
  assert.deepEqual(Buffer.from(await updated.arrayBuffer()), bytes);
});

test('completed CSV and all-fields XLSX are byte-identical after an issue edit and a new comment', async t => {
  const f = await issueFixture(t);
  const issue = await response<{key: string; version: number}>(await f.request(f.admin, f.list, 'POST', {title: 'Сверить накладную'}), 201);
  const snapshots = [];
  for (const format of ['csv', 'xlsx']) {
    const job = await terminal(f, f.viewer, await response<Job>(await f.request(f.viewer, jobs, 'POST', {
      format, fields: 'all', q: 'summary ~ "накладную"',
    }), 202));
    assert.equal(job.state, 'completed', job.errorCode ?? undefined);
    assert.equal(job.total, 1);
    const path = jobs + '/' + job.id + '/file';
    const file = await f.request(f.viewer, path);
    assert.equal(file.status, 200);
    snapshots.push({path, format, bytes: Buffer.from(await file.arrayBuffer())});
  }
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {title: 'Приёмка завершена'}), 200);
  await response(await f.request(f.member, '/issues/' + issue.key + '/comments', 'POST', {body: 'Принято на склад № 7'}), 201);
  const statuses = [];
  for (const snapshot of snapshots) {
    const file = await f.request(f.viewer, snapshot.path);
    statuses.push([snapshot.format, file.status]);
    if (file.ok) assert.deepEqual(Buffer.from(await file.arrayBuffer()), snapshot.bytes);
    else await file.arrayBuffer();
  }
  assert.deepEqual(statuses, [['csv', 200], ['xlsx', 200]]);
});

test('revoking the originating token also prevents downloading its snapshot from a browser session', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Накладная'}), 201);
  const token = await response<{id: string; secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Файлы поставки', scopes: ['write'],
  }), 201);
  const job = await terminal(f, f.viewer, await response<Job>(await fetch(f.base + jobs, {
    method: 'POST', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'}, body: '{}',
  }), 202));
  assert.equal(job.state, 'completed');
  const path = jobs + '/' + job.id + '/file';
  const before = await f.request(f.viewer, path);
  assert.equal(before.status, 200);
  await before.arrayBuffer();
  await response(await f.request(f.viewer, '/profile/tokens/' + token.id, 'DELETE'), 204);
  await rejected(await f.request(f.viewer, path), 409, 'EXPORT_ACCESS_CHANGED');
});

test('an attachment policy change revokes a snapshot containing attachment names', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id: string; key: string}>(await f.request(f.admin, f.list, 'POST', {title: 'Манифест склада'}), 201);
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES($1,$2,$3,'Ведомость паллет.pdf','application/pdf',46000,false)`, [randomUUID(), issue.id, f.admin.id]);
  const enqueue = async (fields: string) => terminal(f, f.viewer,
    await response<Job>(await f.request(f.viewer, jobs, 'POST', {format: 'csv', fields}), 202));
  const withAttachment = await enqueue('all');
  const summary = await enqueue('current');
  const file = (job: Job) => f.request(f.viewer, jobs + '/' + job.id + '/file');
  assert.match(await (await file(withAttachment)).text(), /Ведомость паллет/u);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{
    name: 'Вложения со склада', blocks: ['attachments'], projectIds: [f.main.id], exceptProjectIds: [], classifications: [],
  }])]);
  await rejected(await file(withAttachment), 409, 'EXPORT_ACCESS_CHANGED');
  const unchanged = await file(summary);
  assert.equal(unchanged.status, 200);
  assert.match(await unchanged.text(), /Манифест склада/u);
});

test('a newer worklog leaves the snapshot intact until access to the exported worklog is revoked', async t => {
  const f = await issueFixture(t);
  const issue = await response<{key: string}>(await f.request(f.member, f.list, 'POST', {title: 'Сверить акт ночной смены'}), 201);
  const worklog = '/issues/' + issue.key + '/worklogs';
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES('Ночная смена склада') RETURNING id",
  );
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',
    [group!.id, f.member.id, f.viewer.id]);
  const old = 'Закрытая сверка груза № 8';
  await response(await f.request(f.member, worklog, 'POST', {
    visibility: {kind: 'group', id: group!.id}, seconds: 600, startedAt: '2026-11-21T08:30:00Z', comment: old,
  }), 201);
  const job = await terminal(f, f.viewer, await response<Job>(await f.request(f.viewer, jobs, 'POST', {
    format: 'csv', fields: 'all',
  }), 202));
  assert.equal(job.state, 'completed', job.errorCode ?? undefined);
  const path = jobs + '/' + job.id + '/file';
  const before = await f.request(f.viewer, path);
  const original = await before.text();
  assert.equal(before.status, 200, original);
  assert.match(original, new RegExp(old));
  await response(await f.request(f.member, worklog, 'POST', {
    seconds: 600, startedAt: '2026-11-22T08:30:00Z', comment: 'Сверка завершена',
  }), 201);
  assert.equal(await (await f.request(f.viewer, path)).text(), original);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [group!.id, f.viewer.id]);
  await response(await f.request(f.viewer, '/issues/' + issue.key), 200);
  await rejected(await f.request(f.viewer, path), 409, 'EXPORT_ACCESS_CHANGED');
});

test('completed files respect owner count and byte quotas and DELETE releases storage', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const settings = await response<{version: number; maxRows: number}>(await f.request(f.admin, '/admin/export'), 200);
  const update = {version: settings.version, maxRows: settings.maxRows, maxFilesPerOwner: 1, maxBytesPerOwner: 1024};
  await response(await f.request(f.viewer, '/admin/export', 'PATCH', update), 403);
  await response(await f.request(f.admin, '/admin/export', 'PATCH', {...update, maxBytesPerOwner: 0}), 400);
  await response(await f.request(f.admin, '/admin/export', 'PATCH', update), 200);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Опись', description: 'Склад временного хранения. '.repeat(35)}), 201);
  const queue = async (owner = f.viewer, fields = 'current') => terminal(f, owner,
    await response<Job>(await f.request(owner, jobs, 'POST', {format: 'csv', fields}), 202));
  const first = await queue();
  assert.equal(first.state, 'completed');
  assert.equal((await queue()).errorCode, 'EXPORT_STORAGE_LIMIT');
  assert.equal((await queue(f.member)).state, 'completed');
  await response(await f.request(f.viewer, jobs + '/' + first.id, 'DELETE'), 200);
  assert.equal((await f.db.pool.query('SELECT FROM issue_export_file_parts WHERE job_id=$1', [first.id])).rowCount, 0);
  assert.equal((await queue(f.viewer, 'all')).errorCode, 'EXPORT_STORAGE_LIMIT');
  assert.equal((await queue()).state, 'completed');
});

test('expired file parts are removed even while job metadata is retained', async t => {
  const previous = process.env.ISSUE_EXPORT_JOB_RETENTION_DAYS;
  process.env.ISSUE_EXPORT_JOB_RETENTION_DAYS = '7';
  t.after(() => {
    if (previous === undefined) delete process.env.ISSUE_EXPORT_JOB_RETENTION_DAYS;
    else process.env.ISSUE_EXPORT_JOB_RETENTION_DAYS = previous;
  });
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Опись груза'}), 201);
  const job = await terminal(f, f.viewer, await response<Job>(await f.request(f.viewer, jobs, 'POST', {}), 202));
  assert.equal(job.state, 'completed');
  await f.db.pool.query("UPDATE issue_export_jobs SET expires_at=now()-interval '1 second' WHERE id=$1", [job.id]);
  const path = jobs + '/' + job.id;
  await response(await f.request(f.viewer, path + '/file'), 404);
  const until = performance.now() + 3500;
  while ((await f.db.pool.query('SELECT FROM issue_export_file_parts WHERE job_id=$1', [job.id])).rowCount) {
    assert.ok(performance.now() < until, 'expired parts are removed by the file expiry worker');
    await delay(50);
  }
  await f.app.get(ExportJobRetention).purge();
  assert.equal((await response<Job>(await f.request(f.viewer, path), 200)).downloadUrl, null);
  assert.equal((await f.db.pool.query('SELECT FROM issue_export_file_parts WHERE job_id=$1', [job.id])).rowCount, 0);
  assert.equal((await f.db.pool.query('SELECT FROM issue_export_batches WHERE job_id=$1', [job.id])).rowCount, 0);
});

test('a replacement worker resumes Office assembly while another owner can finish an export', async t => {
  let replica: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => { await replica?.close(); });
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Сверить накладную № 218'}), 201);
  const lock = await f.db.pool.connect();
  const mutex = "hashtextextended('taskcup:issue-export:assembly:' || $1,0)";
  let workbook: Job | undefined;
  try {
    workbook = await paused(f, async () => {
      const queued = await response<Job>(await f.request(f.viewer, jobs, 'POST', {format: 'xlsx'}), 202);
      await lock.query('SELECT pg_advisory_lock(' + mutex + ')', [queued.id]);
      return queued;
    });
    const until = performance.now() + 6000;
    while (!(await f.db.pool.query('SELECT id FROM issue_export_jobs WHERE id=$1 AND assembly_pending', [workbook.id])).rowCount) {
      assert.ok(performance.now() < until, 'Office staging persisted before restart');
      await delay(20);
    }
    await f.app.get(ExportJobWorker).onModuleDestroy();
    const interruptedLease = randomUUID();
    await f.db.pool.query(`UPDATE issue_export_jobs SET assembly_id=$2,ready_at=clock_timestamp()
      WHERE id=$1`, [workbook.id, interruptedLease]);
    replica = await createApp();
    await replica.listen(0, '127.0.0.1');
    const csv = await response<Job>(await f.request(f.member, jobs, 'POST', {format: 'csv'}), 202);
    assert.equal((await terminal(f, f.member, csv)).state, 'completed');
    const pending = await response<Job>(await f.request(f.viewer, jobs + '/' + workbook.id), 200);
    assert.equal(pending.state, 'running');
    assert.equal(pending.processed, 1);
    const {rows: [lease]} = await f.db.pool.query<{assembly_id: string}>(
      'SELECT assembly_id FROM issue_export_jobs WHERE id=$1', [workbook.id],
    );
    assert.equal(lease?.assembly_id, null);
  } finally {
    if (workbook) await lock.query('SELECT pg_advisory_unlock(' + mutex + ')', [workbook.id]);
    lock.release();
  }
  assert.ok(workbook);
  const ready = await terminal(f, f.viewer, workbook);
  assert.equal(ready.state, 'completed', ready.errorCode ?? undefined);
  const res = await f.request(f.viewer, jobs + '/' + workbook.id + '/file');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString('hex'), '504b0304');
});
