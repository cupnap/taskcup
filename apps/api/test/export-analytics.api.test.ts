import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import sharp from 'sharp';
import {registerQueryField} from '../src/modules/query';
import {issueFixture, rejected, response} from './issues-fixture';
import {inspectPdf} from './pdf-inspect';

async function exported(res: Response, format: 'png' | 'pdf') {
  assert.equal(res.status, 200, res.status === 200 ? undefined : await res.text());
  assert.equal(res.headers.get('content-type'), format === 'png' ? 'image/png' : 'application/pdf');
  assert.match(res.headers.get('content-disposition') ?? '', new RegExp('^attachment; filename="[^"]+\\.' + format + '"$'));
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  const file = Buffer.from(await res.arrayBuffer());
  if (format === 'png') {
    const {width, height} = await sharp(file).metadata();
    assert.ok(width && width >= 800 && height && height >= 100);
  } else {
    assert.equal(file.subarray(0, 8).toString(), '%PDF-1.4');
    const trailer = /startxref\n(\d+)\n%%EOF\n$/.exec(file.subarray(-100).toString());
    assert.ok(trailer);
    assert.equal(file.subarray(Number(trailer[1]), Number(trailer[1]) + 4).toString(), 'xref');
  }
  return file;
}

const block = (projectIds: string[]) => JSON.stringify([{
  name: 'Не выгружать накладные', blocks: ['export'], projectIds, exceptProjectIds: [], classifications: [],
}]);

test('dashboard exports valid PNG and PDF with the same visible issues and current export policy', async t => {
  const f = await issueFixture(t);
  const allowed = await f.project('WHARF');
  const widget = (q: string) => ({id: randomUUID(), kind: 'results', column: 0, fields: ['key', 'title'], source: {kind: 'tql', q}});
  const setup = async (widgets: ReturnType<typeof widget>[]) => {
    const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
      name: 'Сводка по накладным • смена № 4', widgets, share: {kind: 'project', id: f.main.id},
    }), 201);
    return '/dashboards/' + dashboard.id + '/export';
  };
  const url = await setup([widget('project = SHIP')]);
  const mixed = await setup([widget(''), widget('project = SHIP')]);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Перенести груз с центрального склада'}), 201);
  const visible = await exported(await f.request(f.viewer, url + '?format=png'), 'png');
  const hidden = await response<{id: string}>(await f.request(f.admin, f.list, 'POST', {title: 'СЕКРЕТ: закрытое распоряжение'}), 201);
  await f.db.pool.query(`WITH level AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,'Закрыто',ARRAY['role:admin']) RETURNING id)
    UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, hidden.id]);
  assert.deepEqual(await exported(await f.request(f.viewer, url + '?format=png'), 'png'), visible);
  assert.notDeepEqual(await exported(await f.request(f.admin, url + '?format=png'), 'png'), visible);
  await exported(await f.request(f.viewer, url + '?format=pdf'), 'pdf');
  const denied = await response(await f.request(f.outsider, url + "?format=pdf"), 404);
  const absent = await response(await f.request(f.outsider, "/dashboards/" + randomUUID() + "/export?format=pdf"), 404);
  assert.deepEqual(denied, absent);
  await response(await f.request(f.viewer, url + '?format=xls'), 400);
  await response(await f.request(f.viewer, '/dashboards/malformed/export?format=pdf'), 400);

  await response(await f.request(f.admin, '/projects/' + allowed.id + '/issues', 'POST', {title: 'Закрытая погрузка'}), 201);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [block([allowed.id])]);
  await exported(await f.request(f.admin, url + '?format=pdf'), 'pdf');
  await rejected(await f.request(f.admin, mixed + '?format=pdf'), 403, 'POLICIES_EXPORT_DENIED');
  await exported(await f.request(f.viewer, mixed + '?format=pdf'), 'pdf');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [block([f.main.id])]);
  await rejected(await f.request(f.viewer, url + '?format=png'), 403, 'POLICIES_EXPORT_DENIED');
});

test('board report exports keep report permissions, validate parameters and enforce project policy before rendering', async t => {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1 LIMIT 1', [f.main.id]);
  const url = '/boards/' + board!.id + '/reports/export';
  const query = 'kind=distribution&field=status';
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Проверить загрузку ночного рейса'}), 201);
  await exported(await f.request(f.viewer, url + '?' + query + '&format=png'), 'png');
  await exported(await f.request(f.viewer, url + '?' + query + '&format=pdf'), 'pdf');
  const date = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const long = await exported(await f.request(f.viewer,
    url + '?kind=flow&format=pdf&from=' + date(-45) + '&to=' + date(1)), 'pdf');
  assert.ok((await inspectPdf(long)).length > 1, 'long report spans PDF pages');
  await response(await f.request(f.viewer, url + '?kind=flow&format=png'), 400);
  await response(await f.request(f.viewer, url + '?' + query + '&format=docx'), 400);
  const hidden = await f.request(f.outsider, url + '?' + query + '&format=pdf');
  const absent = await f.request(f.outsider, '/boards/' + randomUUID() + '/reports/export?' + query + '&format=pdf');
  assert.equal(hidden.status, 404);
  assert.equal(absent.status, 404);
  assert.deepEqual(await hidden.json(), await absent.json());
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals, 'role:viewer') WHERE action='report.view'");
  await rejected(await f.request(f.viewer, url + '?' + query + '&format=png'), 403, 'FORBIDDEN');
  await exported(await f.request(f.member, url + '?' + query + '&format=png'), 'png');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [block([f.main.id])]);
  await rejected(await f.request(f.member, url + '?' + query + '&format=png'), 403, 'POLICIES_EXPORT_DENIED');
});

test('exports of a saved-filter board enforce every visible contributing project without blocking an unrelated selection', async t => {
  const f = await issueFixture(t);
  const remote = await f.project('QUAY');
  for (const project of [f.main, remote]) {
    await response(await f.request(f.admin, '/projects/' + project.id + '/issues', 'POST', {
      title: 'Ночная инвентаризация', labels: ['ночная смена'], assigneeId: f.admin.id,
      extensions: {remainingEstimate: 3600},
    }), 201);
  }
  const view = async (q: string) => {
    const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      name: 'Выборка для отчёта', q, share: {kind: 'all'},
    }), 201);
    const {id: boardId} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
      name: q.startsWith('project') ? 'Терминал' : 'Ночная приёмка', kind: 'kanban', filterId,
    }), 201);
    return '/boards/' + boardId + '/reports/export?format=pdf&kind=';
  };
  const both = await view('labels = "ночная смена"');
  const local = await view('project = SHIP');
  await exported(await f.request(f.admin, both + 'distribution&field=status'), 'pdf');
  await exported(await f.request(f.admin, both + 'timeTracking'), 'pdf');
  await exported(await f.request(f.admin, both + 'userWorkload&userId=' + f.admin.id), 'pdf');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [block([remote.id])]);
  await rejected(await f.request(f.admin, both + 'distribution&field=status'), 403, 'POLICIES_EXPORT_DENIED');
  await rejected(await f.request(f.admin, both + 'timeTracking'), 403, 'POLICIES_EXPORT_DENIED');
  await rejected(await f.request(f.admin, both + 'userWorkload&userId=' + f.admin.id), 403, 'POLICIES_EXPORT_DENIED');
  await exported(await f.request(f.admin, local + 'distribution&field=status'), 'pdf');
  await exported(await f.request(f.admin, local + 'timeTracking'), 'pdf');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', ['[]']);
  await exported(await f.request(f.admin, both + 'distribution&field=status'), 'pdf');
});

test('rendered analytics cannot be delivered after its token is revoked in flight', async t => {
  const f = await issueFixture(t);
  const gate = 20724;
  await f.db.pool.query(`CREATE FUNCTION analytics_credential_gate(n int) RETURNS int LANGUAGE plpgsql VOLATILE AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${gate}); RETURN n; END $$`);
  t.after(registerQueryField('exportAnalyticsGate', {kind: 'number', expression: 'analytics_credential_gate(i.number)'}));
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Проверить остатки на складе'}), 201);
  const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Сводка по остаткам', share: {kind: 'project', id: f.main.id},
    widgets: [{id: randomUUID(), kind: 'distribution', column: 0, field: 'status', chart: 'bar',
      source: {kind: 'tql', q: 'exportAnalyticsGate > 0'}}],
  }), 201);
  const credential = await response<{id: string; secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Сводка по остаткам', scopes: ['read'],
  }), 201);
  const endpoint = '/dashboards/' + dashboard.id + '/export?format=png';
  const bearer = () => fetch(f.base + endpoint, {headers: {authorization: 'Bearer ' + credential.secret}});
  await exported(await bearer(), 'png');

  const lock = await f.db.pool.connect();
  let pending: Promise<Response>;
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [gate]);
    pending = bearer();
    const deadline = performance.now() + 1800;
    while (!(await f.db.pool.query(
      `SELECT FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
         AND locktype='advisory' AND objid=$1 AND NOT granted`, [gate],
    )).rowCount) {
      assert.ok(performance.now() < deadline, 'export entered the snapshot before revocation');
      await delay(10);
    }
    await response(await f.request(f.viewer, '/profile/tokens/' + credential.id, 'DELETE'), 204);
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [gate]);
    lock.release();
  }
  const result = await pending!;
  assert.equal(result.headers.get('content-disposition'), null);
  await rejected(result, 401, 'UNAUTHENTICATED');
});
