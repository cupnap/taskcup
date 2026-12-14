import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {text} from 'node:stream/consumers';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, Issue} from '@taskcup/shared';
import {DOMParser} from '@xmldom/xmldom';
import {Pool} from 'pg';
import {fromBuffer} from 'yauzl';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {seed} from '../src/seed';
import {registerQueryField} from '../src/modules/query';
import {createTestServer} from './harness';
import {issueFixture, rejected, response} from './issues-fixture';


async function openOfficePart(bytes: Buffer, path: string) {
  return new Promise<string>((resolve, reject) => fromBuffer(bytes, {lazyEntries: true}, (error, zip) => {
    if (error) return reject(error);
    zip.on('error', reject);
    zip.on('end', () => reject(new Error('Missing package part ' + path)));
    zip.on('entry', entry => {
      if (entry.fileName !== path) return zip.readEntry();
      zip.openReadStream(entry, (failure, stream) => {
        if (failure) {
          zip.close();
          reject(failure);
          return;
        }
        void text(stream).then(resolve, reject).finally(() => zip.close());
      });
    });
    zip.readEntry();
  }));
}

test('CSV and Excel CSV neutralize leading invisible characters and pipe-prefixed cells', async t => {
  const f = await issueFixture(t);
  const entries = ['\u200B=Склад', '\u202E\u2060+Накладная', '\u034F@Экспедитор', '|Возврат', 'Опись|=Строка'];
  for (const title of entries)
    await response(await f.request(f.admin, f.list, 'POST', {title}), 201);
  for (const format of ['csv', 'excel-csv']) {
    const file = await f.request(f.viewer, '/query/export?columns=title&format=' + format);
    assert.equal(file.status, 200);
    const rows = (await file.text()).trimEnd().split('\r\n').slice(1);
    assert.deepEqual(new Set(rows), new Set([
      ...entries.slice(0, 3).map(title => "'" + title), '"\'|Возврат"', '"Опись|=Строка"',
    ]));
  }
});

test('search exports all fields and keeps current columns, ordering and safe cells', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/issues';
  await response(await f.request(f.admin, path, 'POST', {title: '=1+2', description: 'Накладная: склад № 4'}), 201);
  await response(await f.request(f.admin, path, 'POST', {title: 'Проверить остатки'}), 201);
  const base = '/query/export?' + new URLSearchParams({q: 'project = SHIP ORDER BY key DESC'});
  const current = await f.request(f.admin, base);
  assert.equal(current.status, 200);
  assert.match(await current.text(), /^Ключ задачи,Название\r\nSHIP-2,Проверить остатки\r\nSHIP-1,'=1\+2\r\n$/u);
  for (const format of ['csv', 'excel-csv', 'json', 'xml', 'rss', 'html', 'print-details']) {
    const downloaded = await f.request(f.admin, base + '&fields=all&format=' + format);
    assert.equal(downloaded.status, 200, format);
    const contents = await downloaded.text();
    assert.match(contents, /Накладная: склад № 4/u, format);
    assert.ok(contents.indexOf('SHIP-2') < contents.indexOf('SHIP-1'), format);
  }
  for (const [format, part] of [['xlsx', 'xl/worksheets/sheet1.xml'], ['docx', 'word/document.xml']]) {
    const downloaded = await f.request(f.admin, base + '&format=' + format + '&fields=all');
    assert.equal(downloaded.status, 200, format);
    const contents = await openOfficePart(Buffer.from(await downloaded.arrayBuffer()), part!);
    assert.match(contents, /Накладная: склад № 4/u);
    assert.match(contents, /=1\+2/u);
    assert.doesNotMatch(contents, /<f[ >]/u, 'a spreadsheet title beginning with = must be an inline string');
    const root = new DOMParser().parseFromString(contents, 'text/xml').documentElement;
    assert.equal(root?.localName, format === 'xlsx' ? 'worksheet' : 'document');
  }
  const printable = await f.request(f.admin, base + '&format=print-list');
  assert.equal(printable.status, 200);
  assert.match(printable.headers.get('content-disposition')!, /^inline/u);
  assert.match(await printable.text(), /<table>.*<thead>/su);
  await response(await f.request(f.admin, base + '&format=bogus'), 400);
});

test('single-issue print and downloads enforce visibility before export policy', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('WHARF');
  for (const p of [f.main, hidden]) {
    await response(await f.request(f.admin, '/projects/' + p.id + '/issues', 'POST', {
      title: 'Поставка <срочно>', description: 'Заказ № 49',
    }), 201);
  }
  for (const format of ['xml', 'docx', 'print-details']) {
    const path = (key: string) => '/export/issues/' + key + '?format=' + format;
    const allowed = await f.request(f.viewer, path('SHIP-1'));
    assert.equal(allowed.status, 200, format);
    if (format !== 'docx') assert.match(await allowed.text(), /Заказ № 49/u);
    const denied = await f.request(f.viewer, path('WHARF-1'));
    const absent = await f.request(f.viewer, path('WHARF-2'));
    assert.equal(denied.status, 404);
    assert.equal(absent.status, 404);
    assert.deepEqual(await denied.json(), await absent.json());
    await response(await f.request(f.viewer, path('bad')), 400);
  }
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{
    name: 'Закрытые поставки', blocks: ['export'], projectIds: [f.main.id], exceptProjectIds: [], classifications: [],
  }])]);
  await rejected(await f.request(f.viewer, '/export/issues/SHIP-1?format=xml'), 403, 'POLICIES_EXPORT_DENIED');
  await rejected(await f.request(f.admin, '/query/export?q=project%20%3D%20SHIP&format=json'), 403, 'POLICIES_EXPORT_DENIED');
});

test('all fields exports tracked issue metadata and participant counts without participant identities', async t => {
  const f = await issueFixture(t);
  const created = await response<{key: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить старый терминал выдачи',
    extensions: {environment: 'Склад № 17, терминал Linux', startDate: '2027-02-19'},
  }), 201);
  const issue = '/issues/' + created.key;
  await response(await f.request(f.admin, issue + '/votes', 'PUT'), 200);
  const query = '/query/export?' + new URLSearchParams({q: 'key = ' + created.key, format: 'json', fields: 'all'});
  const data = await response<{issues: Record<string, unknown>[]}>(await f.request(f.viewer, query), 200);
  const row = data.issues[0]!;
  assert.equal(row.environment, 'Склад № 17, терминал Linux');
  assert.equal(row.startDate, '2027-02-19');
  assert.equal(row.votes, 1);
  assert.equal(typeof row.watchers, 'number');
  assert.ok(!Object.hasOwn(row, 'watcher') && !Object.hasOwn(row, 'voter'));
});

test('XML includes all permitted fields and usable attachment metadata by default', async t => {
  const f = await issueFixture(t);
  const task = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить заявку на выдачу', description: 'Ссылка на инвентарную карточку.',
  }), 201);
  const attachmentId = randomUUID();
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES($1,$2,$3,'Опись склада от 21.11.pdf','application/pdf',46149,false)`, [attachmentId, task.id, f.member.id]);
  const search = '/query/export?' + new URLSearchParams({q: 'project = SHIP', format: 'xml'});
  const xml = await f.request(f.viewer, search);
  assert.equal(xml.status, 200);
  const body = new DOMParser().parseFromString(await xml.text(), 'text/xml');
  assert.match(body.getElementsByTagName('description')[1]?.textContent ?? '', /инвентарную карточку/u);
  const attachment = body.getElementsByTagName('attachment')[0];
  assert.ok(attachment);
  assert.equal(attachment.getAttribute('name'), 'Опись склада от 21.11.pdf');
  assert.equal(attachment.getAttribute('size'), '46149');
  const route = '/issues/' + task.key + '/attachments/' + attachmentId;
  assert.equal(new URL(attachment.getAttribute('url')!).pathname, '/api' + route);
  await response(await f.request(f.viewer, route + '/meta'), 200);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{
    name: 'Поля без вложений', blocks: ['attachments'], projectIds: [f.main.id], exceptProjectIds: [], classifications: [],
  }])]);
  const restricted = await f.request(f.viewer, search);
  assert.equal(restricted.status, 200);
  assert.doesNotMatch(await restricted.text(), new RegExp('Опись склада|' + attachmentId, 'u'));
});

test('administrators can update a versioned export limit and enforcement precedes delivery', async t => {
  const f = await issueFixture(t);
  const settings = '/admin/export';
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const original = await response<{maxRows:number;version:number}>(await f.request(f.admin, settings), 200);
  const update = {maxRows: 1, version: original.version};
  await response(await f.request(f.viewer, settings, 'PATCH', update), 403);
  await response(await f.request(f.admin, settings, 'PATCH', {...update, maxRows: 0}), 400);
  await response(await f.request(f.admin, settings, 'PATCH', update), 200);
  await response(await f.request(f.admin, settings, 'PATCH', update), 409);
  const event = await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='export.settings.changed'");
  assert.deepEqual(event.rows, [{payload:{maxRows:1, version:original.version+1}}]);
  const audit = await f.db.pool.query("SELECT actor_id FROM audit_entries WHERE action='export.manage' AND method='PATCH'");
  assert.deepEqual(audit.rows, [{actor_id:f.admin.id}]);
  for (const title of ['Проверить оплату', 'Согласовать отгрузку']) {
    await response(await f.request(f.admin, '/projects/' + f.main.id + '/issues', 'POST', {title}), 201);
  }
  await rejected(await f.request(f.viewer, '/query/export?format=xml'), 422, 'TQL_EXPORT_LIMIT');
});


test('all-field export uses readable custom-field context, comment text and partial policy in every format', async t => {
  const f = await issueFixture(t);
  const blocked = await f.project('WHARF');
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    name: 'Номер накладной', kind: 'text',
  }), 201);
  const blockedField = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + blocked.id + '/custom-fields', 'POST', {
    name: 'Закрытый расчёт', kind: 'text',
  }), 201);
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Поставка <срочно>', description: 'Новая поставка',
    extensions: {customFields: {[field.id]: 'АКТ-581'}},
  }), 201);
  await response(await f.request(f.admin, '/issues/' + created.key + '/comments', 'POST', {body: 'Согласовано, ждём оплату'}), 201);
  await response(await f.request(f.admin, '/issues/' + created.key + '/comments', 'POST', {body: 'Получен аванс'}), 201);
  await response(await f.request(f.admin, '/projects/' + blocked.id + '/issues', 'POST', {
    title: 'Закрытая поставка',
    extensions: {customFields: {[blockedField.id]: 'Секретное приложение'}},
  }), 201);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{
    name: 'Защищённый проект', blocks: ['export'], projectIds: [blocked.id], exceptProjectIds: [], classifications: [],
  }])]);

  const json = await f.request(f.admin, '/query/export?format=json&fields=all');
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('x-taskcup-export-scope'), 'partial');
  const payload = await json.text();
  const body = JSON.parse(payload) as {scope: string; issues: Record<string, unknown>[]};
  assert.equal(body.scope, 'partial');
  assert.equal(body.issues.length, 1);
  assert.equal(body.issues[0]?.['cf[' + field.id + ']'], 'АКТ-581');
  assert.match(payload, /Согласовано, ждём оплату/u);
  assert.doesNotMatch(payload, new RegExp(blockedField.id + '|WHARF|Секретное приложение', 'u'));
  const csv = await f.request(f.admin, '/query/export?format=csv&fields=all');
  assert.equal(csv.status, 200);
  const cells = (await csv.text()).split('\r\n');
  assert.match(cells[0]!, /Комментарии,Комментарии/u);
  assert.match(cells[0]!, /Номер накладной/u);
  assert.match(cells[1]!, /Согласовано, ждём оплату.*Получен аванс/u);
  const feed = await f.request(f.admin, '/query/export?format=rss-comments');
  assert.equal(feed.status, 200);
  const items = new DOMParser().parseFromString(await feed.text(), 'text/xml').getElementsByTagName('item');
  assert.equal(items.length, 2);
  assert.equal(items[1]?.getElementsByTagName('description')[0]?.textContent, 'Получен аванс');
  const html = await f.request(f.admin, '/query/export?format=print-details');
  assert.equal(html.status, 200);
  const document = await html.text();
  assert.match(document, /Поставка &lt;срочно&gt;/u);
  assert.doesNotMatch(document, /Закрытый расчёт|Закрытая поставка/u);
  assert.match(document, /Номер накладной/u);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Отчёт по несуществующему номеру', q: 'project = SHIP AND rank > 9999',
  }), 201);
  const saved = await response<{issues: unknown[]}>(await f.request(f.admin, '/query/export?format=json&filterId=' + filter.id), 200);
  assert.deepEqual(saved.issues, []);
  const spec = await response<{paths: Record<string, {get: {responses: Record<string, {content: Record<string, unknown>}>}}>}>(await fetch(f.base + '/openapi.json'), 200);
  assert.ok(spec.paths['/query/export']?.get.responses['200']?.content['application/rss+xml']);
});

test('export upgrade preserves seeded issues and settings and replaces legacy content proofs safely', async t => {
  const oldDemoAdmin = process.env.DEMO_ADMIN_PASSWORD;
  const oldDemoUser = process.env.DEMO_USER_PASSWORD;
  process.env.DEMO_ADMIN_PASSWORD = 'Локальная проверка экспорта 2026';
  process.env.DEMO_USER_PASSWORD = 'Локальная проверка данных 2026';
  let before: unknown[] = [];
  let cookie = '';
  let completedId = '';
  let runningId = '';
  const readIssue = "SELECT i.id,p.key,i.number,i.title,i.description FROM issues i JOIN projects p ON p.id=i.project_id WHERE p.key='MOB'";
  const server = await createTestServer(async () => {
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await seed(pool);
      const {rows:[admin]} = await pool.query<{id: string}>("SELECT id FROM users WHERE email='admin@taskcup.test'");
      const {rows:[project]} = await pool.query<{id:string;type:string;status:string;priority:string}>(`
        SELECT p.id,t.id AS type,s.id AS status,c.id AS priority FROM projects p
        CROSS JOIN LATERAL (SELECT id FROM issue_types WHERE project_id=p.id AND is_default LIMIT 1) t
        CROSS JOIN LATERAL (SELECT id FROM issue_statuses WHERE project_id=p.id AND is_default LIMIT 1) s
        CROSS JOIN LATERAL (SELECT id FROM project_issue_priorities WHERE project_id=p.id ORDER BY position LIMIT 1) c
        WHERE p.key='MOB'`);
      await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
        VALUES($1,1,$2,$3,$4,'Вход через мобильный кабинет','Проверить уведомление и пароль',$5)`,
      [project!.id,project!.type,project!.status,project!.priority,admin!.id]);
      before = (await pool.query(readIssue)).rows;
      const session = randomBytes(32).toString('hex');
      const {rows:[credential]} = await pool.query<{id: string}>(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day') RETURNING id",
        [admin!.id,tokenHash(session)]);
      cookie = 'taskcup_session=' + session;
      await pool.query('UPDATE export_settings SET max_rows=25000,version=3');
      await pool.query('INSERT INTO issue_export_owners(actor_id) VALUES($1)', [admin!.id]);
      const {rows: [completed, running]} = await pool.query<{id: string}>(`
        INSERT INTO issue_export_jobs(actor_id,credential,request,state,total,processed,expires_at,file_bytes)
        VALUES($1,$2,$3,'completed',1,1,now()+interval '1 day',6),
          ($1,$2,$3,'running',1,1,NULL,6) RETURNING id`,
      [admin!.id, {sessionId: credential!.id, tokenId: null, delegated: false}, {format: 'csv', q: 'project = MOB'}]);
      completedId = completed!.id;
      runningId = running!.id;
      await pool.query(`INSERT INTO issue_export_file_parts(job_id,position,bytes)
        SELECT id,0,convert_to('Акт','UTF8') FROM issue_export_jobs`);
      return await createApp();
    } finally {
      await pool.end();
    }
  }, undefined, '3202');
  t.after(() => server.close());
  t.after(() => {
    if (oldDemoAdmin === undefined) delete process.env.DEMO_ADMIN_PASSWORD;
    else process.env.DEMO_ADMIN_PASSWORD = oldDemoAdmin;
    if (oldDemoUser === undefined) delete process.env.DEMO_USER_PASSWORD;
    else process.env.DEMO_USER_PASSWORD = oldDemoUser;
  });
  assert.equal(before.length, 1);
  assert.deepEqual((await server.db.pool.query(readIssue)).rows, before);
  const settings = await response(await fetch(server.base + '/admin/export', {headers:{cookie}}), 200);
  assert.deepEqual(settings, {version: 3, maxRows: 25_000, maxFilesPerOwner: 5, maxBytesPerOwner: 1024 ** 3});
  await rejected(await fetch(server.base + '/export/jobs/' + completedId + '/file', {headers:{cookie}}), 409, 'EXPORT_ACCESS_CHANGED');
  assert.equal((await server.db.pool.query('SELECT FROM issue_export_file_parts WHERE job_id=$1', [completedId])).rowCount, 0);
  const jobPath = server.base + '/export/jobs/' + runningId;
  const until = performance.now() + 4000;
  for (;;) {
    const {state, errorCode} = await response<{state: string; errorCode: string | null}>(await fetch(jobPath, {headers:{cookie}}), 200);
    if (state === 'completed') break;
    assert.ok(state !== 'failed' && performance.now() < until, 'legacy in-flight export rebuilt: ' + errorCode);
    await delay(30);
  }
  const snapshot = await fetch(jobPath + '/file', {headers:{cookie}});
  assert.equal(snapshot.status, 200, snapshot.ok ? undefined : await snapshot.text());
  assert.match(await snapshot.text(), /Вход через мобильный кабинет/u);
  const xml = await fetch(server.base + '/export/issues/MOB-1?format=xml', {headers:{cookie}});
  assert.equal(xml.status, 200);
  assert.match(await xml.text(), /Проверить уведомление и пароль/u);
});


test('revoked token and disabled account cannot receive an in-flight export', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Сверить остатки на складах'}), 201);
  const credential = await response<{id:string; secret:string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Выгрузка накладных', scopes: ['read'],
  }), 201);
  const endpoint = '/query/export?' + new URLSearchParams({q: 'exportCredentialGate > 0', format: 'json'});
  const bearer = (path: string) => fetch(f.base + path, {headers:{authorization:'Bearer ' + credential.secret}});
  const gate = 20722;
  await f.db.pool.query(`CREATE FUNCTION export_credential_gate(n int) RETURNS int LANGUAGE plpgsql VOLATILE AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${gate}); RETURN n; END $$`);
  t.after(registerQueryField('exportCredentialGate', {kind:'number', expression:'export_credential_gate(i.number)'}));
  await response(await bearer(endpoint), 200);
  const scenarios = [
    {send: () => bearer(endpoint), cut: () => f.request(f.viewer, '/profile/tokens/' + credential.id, 'DELETE').then(res => response(res, 204))},
    {send: () => f.request(f.member, endpoint), cut: () => f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id])},
  ];
  for (const {send,cut} of scenarios) {
    const lock = await f.db.pool.connect();
    let inFlight: Promise<Response> | undefined;
    try {
      await lock.query('SELECT pg_advisory_lock($1)', [gate]);
      inFlight = send();
      const deadline = performance.now() + 1800;
      while (!(await f.db.pool.query(
        `SELECT FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
           AND locktype='advisory' AND objid=$1 AND NOT granted`, [gate],
      )).rowCount) {
        assert.ok(performance.now() < deadline, 'export entered its snapshot before revocation');
        await delay(10);
      }
      await cut();
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [gate]);
      lock.release();
    }
    await rejected(await inFlight, 401, 'UNAUTHENTICATED');
  }
});
