import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {
  supportedLocales, type Board, type BoardIssue, type DashboardData, type Issue, type IssueConfigPriority,
  type IssueConfigResolution, type IssueConfigType, type IssueOptions, type IssueSummary, type Page, type Project, type WorkflowState,
} from '@taskcup/shared';
import {seed} from '../src/seed';
import {createTestServer} from './harness';
import {issueFixture, response} from './issues-fixture';

test('German all-field CSV headers resolve registered worklog, form and Zoom labels', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Rücklieferung erfassen'}), 201);
  await response(await f.request(f.admin, '/profile', 'PATCH', {language: 'de'}), 200);
  for (const format of ['csv', 'excel-csv']) {
    const sheet = await f.request(f.admin, '/query/export?' + new URLSearchParams({q: 'project = SHIP', fields: 'all', format}));
    assert.equal(sheet.status, 200);
    const [header, first] = (await sheet.text()).split('\r\n');
    assert.match(first!, /Rücklieferung erfassen/);
    assert.doesNotMatch(header!, /worklog\.(originalEstimate|remainingEstimate)|forms\.(formCount|openFormCount|submittedFormCount|lockedFormCount)|incidents\.zoom\.scheduledAt/);
    for (const label of ['Ursprüngliche Schätzung', 'Geschätzter Restaufwand', 'Anzahl der Formulare', 'Zoom-Meeting'])
      assert.ok(header!.includes(label), header);
  }
});

test('a translated priority keeps its identity in issues, TQL suggestions, filtering and CSV', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const input = {
    name: 'Проверка поставки',
    description: 'Приоритет оперативной проверки поставки',
    translations: {de: {name: 'Lieferprüfung', description: 'Dringende Prüfung der Lieferung'}},
  };
  const catalog = '/admin/issue-config/priorities';
  await response(await f.request(f.member, catalog, 'POST', input), 403);
  await response(await f.request(f.admin, catalog, 'POST', {...input, translations: {xx: {name: 'Falsche Sprache'}}}), 400);
  const priority = await response<IssueConfigPriority>(await f.request(f.admin, catalog, 'POST', input), 201);
  await response(await f.request(f.admin, catalog + '/' + priority.id, 'PATCH', {...input, version: priority.version + 1}), 409);

  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить накладную перед разгрузкой', priorityId: priority.id,
  }), 201);
  assert.equal(issue.priority.id, priority.id);
  assert.equal(issue.priority.name, 'Lieferprüfung');
  const suggestions = await response<{results: {displayName: string}[]}>(await f.request(f.member,
    '/query/jql/autocompletedata/suggestions?' + new URLSearchParams({fieldName: 'priority', fieldValue: 'Liefer'})), 200);
  assert.ok(suggestions.results.some(choice => choice.displayName === 'Lieferprüfung'));
  const q = 'priority = "Lieferprüfung"';
  const matches = await response<{items: {id: string}[]}>(await f.request(f.member,
    '/query/search?' + new URLSearchParams({q})), 200);
  assert.deepEqual(matches.items.map(item => item.id), [issue.id]);
  const csv = await f.request(f.member, '/query/export?' + new URLSearchParams({q, columns: 'priority'}));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Priorität\r\nLieferprüfung\r\n/);
});

test('type, workflow status and resolution are localized together without rewriting stored IDs', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const type = await response<IssueConfigType>(await f.request(f.admin, '/admin/issue-config/types', 'POST', {
    name: 'Проверка', level: 'standard', translations: {de: {name: 'Prüfung'}},
  }), 201);
  const resolution = await response<IssueConfigResolution>(await f.request(f.admin, '/admin/issue-config/resolutions', 'POST', {
    name: 'Подтверждено', translations: {de: {name: 'Bestätigt'}},
  }), 201);
  const workflow = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, workflow), 200);
  const done = live.statuses.find(status => status.category === 'done')!;
  done.translations = {de: {name: 'Abgeschlossen'}};
  live.workflows[0]!.transitions.find(edge => edge.to === done.id)!.resolution = resolution.id;
  await response(await f.request(f.member, workflow + '/draft', 'PUT', {version, scheme: live}), 403);
  const {version: draft} = await response<WorkflowState>(await f.request(f.admin, workflow + '/draft', 'PUT', {
    version, scheme: live,
  }), 200);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version: draft}), 200);
  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Входной контроль груза', typeId: type.id,
  }), 201);
  const transitions = await response<{id: string; name: string}[]>(
    await f.request(f.member, '/issues/' + issue.key + '/transitions'), 200);
  assert.equal(transitions.find(status => status.id === done.id)?.name, 'Abgeschlossen');
  const finished = await response<Issue>(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId: done.id}), 200);
  assert.equal(finished.type.catalogueId, type.id);
  assert.equal(finished.type.name, 'Prüfung');
  assert.equal(finished.status.id, done.id);
  assert.equal(finished.status.name, 'Abgeschlossen');
  assert.equal(finished.resolution?.id, resolution.id);
  assert.equal(finished.resolution.name, 'Bestätigt');
  const csv = await f.request(f.member, '/query/export?' + new URLSearchParams({
    q: 'type = "Prüfung" AND status = "Abgeschlossen" AND resolution = "Bestätigt"', columns: 'type,status,resolution',
  }));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Typ,Status,Lösung\r\nPrüfung,Abgeschlossen,Bestätigt\r\n/);
});

test('type aliases use readable projects and an explicit project takes precedence in page and count', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const privateType = '00000000-0000-4000-8000-000000000001';
  const publicType = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  await f.db.pool.query(`
    WITH entries AS (
      INSERT INTO issue_type_catalogue(id,name,position,level,translations) VALUES
        ($1,'Сверка таможенных деклараций',101,'standard','{"de":{"name":"Lieferprüfung"}}'),
        ($2,'Проверка накладных',102,'standard','{"de":{"name":"Lieferprüfung"}}')
      RETURNING id,name,position
    )
    INSERT INTO issue_types(project_id,catalogue_id,name,position)
    SELECT CASE WHEN id=$1 THEN $3::uuid ELSE $4::uuid END,id,name,position FROM entries
  `, [privateType, publicType, vault.id, f.main.id]);
  const open = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить накладную перед отгрузкой', typeId: publicType,
  }), 201);
  const restricted = await response<Issue>(await f.request(f.admin, '/projects/' + vault.id + '/issues', 'POST', {
    title: 'Проверить декларацию на груз', typeId: privateType,
  }), 201);
  const defaultIssue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверить вес партии'}), 201);
  async function matches(reader: typeof f.member, q: string, key: string) {
    const params = new URLSearchParams({q});
    const page = await response<{items: Issue[]}>(await f.request(reader, '/query/search?' + params), 200);
    const count = await response<{count: number}>(await f.request(reader, '/query/count?' + params), 200);
    assert.deepEqual(page.items.map(issue => issue.key), [key]);
    assert.equal(count.count, 1);
  }
  await matches(f.member, 'type IN ("Lieferprüfung")', open.key);
  await matches(f.admin, 'type IN ("Lieferprüfung")', restricted.key);
  await matches(f.admin, 'project = SHIP AND type IN ("Lieferprüfung")', open.key);
  await matches(f.admin, 'project = SHIP AND type NOT IN ("Lieferprüfung")', defaultIssue.key);
});

test('administrators can rename a system field for one language without changing its query identifier', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const route = '/admin/settings/system-field-labels/de';
  const input = {version: 0, labels: {'fields.priorityId': 'Dringlichkeit'}};
  await response(await f.request(f.member, route), 403);
  await response(await f.request(f.admin, route.replace(/de$/, 'unbekannt'), 'PUT', input), 400);
  await response(await f.request(f.admin, route, 'PUT', {version: 0, labels: {'fields.missing': 'Unsinn'}}), 400);
  const saved = await response<{version: number}>(await f.request(f.admin, route, 'PUT', input), 200);
  assert.equal(saved.version, 1);
  await response(await f.request(f.admin, route, 'PUT', input), 409);

  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const pack = await response<{messages: Record<string, string>}>(await f.request(f.member, '/site/language-packs/de'), 200);
  assert.equal(pack.messages['fields.priorityId'], 'Dringlichkeit');
  const {visibleFieldNames} = await response<{visibleFieldNames: {value: string; displayName: string}[]}>(
    await f.request(f.member, '/query/jql/autocompletedata'), 200);
  assert.ok(visibleFieldNames.some(field => field.value === 'priority' && field.displayName === 'Dringlichkeit'));
  const csv = await f.request(f.member, '/query/export?' + new URLSearchParams({q: 'project = SHIP', columns: 'priority'}));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Dringlichkeit\r\n/);
});

test('new projects expose translated stock constants in options, cards, transitions and CSV', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin, '/profile', 'PATCH', {language:'ru'}), 200);
  const {id} = await response<Project>(await f.request(f.admin, '/projects', 'POST', {
    key: 'HAFEN', name: 'Портовые операции',
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + id + '/boards', 'POST', {
    name: 'Первая линия', kind: 'kanban',
  }), 201);
  const admin = f.admin;
  const list = '/projects/' + id + '/issues';
  const issue = await response<Issue>(await f.request(admin, list, 'POST', {
    title: 'Проверить накладную перед разгрузкой',
  }), 201);
  assert.equal(issue.status.name, 'К выполнению');

  await response(await f.request(admin, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const options = await response<IssueOptions>(await f.request(admin, '/projects/' + id + '/issue-options'), 200);
  assert.deepEqual(options.statuses.map(({name}) => name), ['Zu erledigen', 'In Bearbeitung', 'Erledigt']);
  assert.deepEqual(options.types.map(({name}) => name), ['Epic', 'Story', 'Aufgabe', 'Fehler', 'Unteraufgabe']);
  assert.deepEqual(options.priorities.map(({name}) => name), ['Höchste', 'Hoch', 'Mittel', 'Niedrig', 'Niedrigste']);
  assert.deepEqual(options.resolutions?.map(({name}) => name), ['Erledigt', 'Wird nicht erledigt', 'Duplikat', 'Nicht reproduzierbar']);
  const translated = await response<Issue>(await f.request(admin, '/issues/' + issue.key), 200);
  assert.deepEqual([translated.status.name, translated.type.name, translated.priority.name], ['Zu erledigen', 'Aufgabe', 'Mittel']);
  assert.deepEqual([translated.status.id, translated.type.id, translated.priority.id], [issue.status.id, issue.type.id, issue.priority.id]);
  const {items: [listed]} = await response<Page<IssueSummary>>(await f.request(admin, list), 200);
  assert.deepEqual([listed?.status.name, listed?.type.name, listed?.priority.name], ['Zu erledigen', 'Aufgabe', 'Mittel']);
  const transitions = await response<{name: string}[]>(await f.request(admin, '/issues/' + issue.key + '/transitions'), 200);
  assert.deepEqual(transitions.map(({name}) => name), ['In Bearbeitung', 'Erledigt']);
  const path = '/boards/' + board.id;
  const detail = await response<Board>(await f.request(admin, path), 200);
  assert.deepEqual(detail.statuses.map(({name}) => name), ['Zu erledigen', 'In Bearbeitung', 'Erledigt']);
  assert.deepEqual(detail.columns.map(({name}) => name), ['Zu erledigen', 'In Bearbeitung', 'Erledigt']);
  const cards = await response<Page<BoardIssue>>(await f.request(admin, path + '/cards'), 200);
  assert.ok(cards.items.some(card => card.id === issue.id && card.statusId === issue.status.id &&
    card.priorityName === 'Mittel' && card.typeName === 'Aufgabe'));
  const q = 'status = "Zu erledigen" AND type = "Aufgabe" AND priority = "Mittel"';
  const csv = await f.request(admin, '/query/export?' + new URLSearchParams({q, columns: 'status,priority,type'}));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Status,Priorität,Typ\r\nZu erledigen,Mittel,Aufgabe\r\n/);
});

test('board settings retain stock translations on a localized save and preserve custom column names', async t => {
  const f = await issueFixture(t);
  const {items: [board]} = await response<Page<Board>>(
    await f.request(f.admin, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + board!.id;
  await response(await f.request(f.admin, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const german = await response<Board>(await f.request(f.admin, path), 200);
  assert.equal(german.columns[0]?.name, 'Zu erledigen');
  const columns = german.columns.map((column, i) => ({...column, name: i === 1 ? 'Prüfung der Ladepapiere' : column.name}));
  const updated = await response<Board>(await f.request(f.admin, path, 'PATCH', {
    name: german.name, swimlanes: german.swimlanes, version: german.version, columns,
  }), 200);
  assert.deepEqual(updated.columns.map(({name}) => name), ['Zu erledigen', 'Prüfung der Ladepapiere', 'Erledigt']);
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'ru'}), 200);
  const russian = await response<Board>(await f.request(f.member, path), 200);
  assert.deepEqual(russian.columns.map(({name}) => name), ['К выполнению', 'Prüfung der Ladepapiere', 'Готово']);
  await response(await f.request(f.admin, path, 'PATCH', {
    name: german.name, swimlanes: german.swimlanes, version: german.version, columns,
  }), 409);
  await response(await f.request(f.outsider, path), 404);
  await response(await f.request(f.admin, '/boards/unbekannt'), 400);
});

test('dashboard statistics and assigned issues use the viewer’s names for issue constants', async t => {
  const f = await issueFixture(t);
  const source = {kind: 'tql', q: 'project = SHIP'};
  await response(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить накладную перед разгрузкой', assigneeId: f.member.id,
  }), 201);
  await f.db.pool.query(`UPDATE issue_statuses SET translations='{"de":{"name":"Ladebereit"}}'
    WHERE project_id=$1 AND is_default`, [f.main.id]);
  const {id} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Приёмка груза', share: {kind: 'project', id: f.main.id}, widgets: [
      {kind: 'distribution', id: randomUUID(), column: 0, source, field: 'status', chart: 'bar'},
      {kind: 'matrix', id: randomUUID(), column: 0, source, first: 'priority', second: 'type'},
      {kind: 'assigned', id: randomUUID(), column: 0, source},
    ],
  }), 201);
  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const {widgets} = await response<DashboardData>(await f.request(f.member, '/dashboards/' + id + '/data'), 200);
  assert.deepEqual(widgets[0]?.rows, [{label: 'Ladebereit', count: 1, color: '#64748b'}]);
  assert.deepEqual(widgets[1]?.rows, [{first: 'Mittel', second: 'Aufgabe', count: 1}]);
  assert.equal(widgets[2]?.rows[0]?.status, 'Ladebereit');
});

test('the stock constant migration preserves seed IDs and existing labels while adding every supported language', async t => {
  for (const key of ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const tables = ['issue_type_catalogue', 'issue_priorities', 'issue_resolutions', 'issue_statuses'];
  const stockNames = [
    'Эпик', 'История', 'Задача', 'Баг', 'Подзадача',
    'Наивысший', 'Высокий', 'Средний', 'Низкий', 'Наинизший',
    'Готово', 'Не будет сделано', 'Дубликат', 'Не воспроизводится', 'К выполнению', 'В работе',
  ];
  type Constant = {id: string; name: string; translations: Record<string, {name?: string; description?: string}>};
  const before = new Map<string, {id: string; name: string}[]>();
  const references = (pool: Pool) => pool.query<{id: string; title: string; status_id: string; priority_id: string; type_id: string}>(
    'SELECT id,title,status_id,priority_id,type_id FROM issues ORDER BY id').then(({rows}) => rows);
  let issueReferences: Awaited<ReturnType<typeof references>> = [];
  const existing = {de: {name: 'Mittlere Dringlichkeit'}, fr: {description: 'Importance normale'}};
  const server = await createTestServer(undefined, undefined, '4260', async legacy => {
    await seed(legacy);
    await legacy.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,1,t.id,s.id,r.id,'Проверить пломбы до выгрузки',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'`);
    issueReferences = await references(legacy);
    assert.equal(issueReferences.length, 1);
    await legacy.query("UPDATE issue_priorities SET translations=$1 WHERE name='Средний'", [existing]);
    await legacy.query("INSERT INTO issue_priorities(name,position) VALUES('Проверка поставки',10)");
    for (const table of tables) before.set(table,
      (await legacy.query('SELECT id,name FROM ' + table + ' ORDER BY id')).rows);
  });
  t.after(() => server.close());
  assert.deepEqual(await references(server.db.pool), issueReferences);

  for (const table of tables) {
    const {rows} = await server.db.pool.query<Constant>('SELECT id,name,translations FROM ' + table + ' ORDER BY id');
    assert.deepEqual(rows.map(({id, name}) => ({id, name})), before.get(table));
    for (const row of rows.filter(({name}) => stockNames.includes(name))) {
      for (const locale of supportedLocales)
        if (locale !== 'ru') assert.ok(row.translations[locale]?.name, table + ' ' + row.name + ' ' + locale);
    }
    if (table === 'issue_priorities') {
      const medium = rows.find(({name}) => name === 'Средний');
      assert.equal(medium?.translations.de?.name, existing.de.name);
      assert.deepEqual(medium?.translations.fr, {name: 'Moyenne', description: existing.fr.description});
      assert.deepEqual(rows.find(({name}) => name === 'Проверка поставки')?.translations, {});
    }
  }
});

test('upgrading a seeded database removes carried-over stock aliases from prior renames without changing issue references', async t => {
  for (const key of ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  let projectId = '';
  let issueId = '';
  let originalIds: {type_id: string; priority_id: string; status_id: string} | undefined;
  const server = await createTestServer(undefined, undefined, '4261', async legacy => {
    await seed(legacy);
    const {rows: [created]} = await legacy.query<{id: string; project_id: string; type_id: string; priority_id: string; status_id: string}>(
      `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
       SELECT p.id,1,t.id,s.id,r.id,'Проверить пломбы до выгрузки',p.lead_id
       FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
       JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
       JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'
       RETURNING id,project_id,type_id,priority_id,status_id`);
    const {id, project_id, ...ids} = created!;
    issueId = id;
    projectId = project_id;
    originalIds = ids;
    await legacy.query(`UPDATE issue_type_catalogue c SET name='Проверка партии',
      translations=jsonb_set(c.translations,'{de,description}','"Wareneingang prüfen"')
      FROM issue_types t WHERE t.id=$1 AND c.id=t.catalogue_id`, [ids.type_id]);
    await legacy.query("UPDATE issue_types SET name='Проверка партии' WHERE id=$1", [ids.type_id]);
    await legacy.query("UPDATE issue_priorities SET name='Срочно к терминалу' WHERE id=$1", [ids.priority_id]);
    await legacy.query(`INSERT INTO workflow_retired_statuses(id,project_id,name,translations)
      SELECT id,project_id,name,translations FROM issue_statuses WHERE id=$1`, [ids.status_id]);
    await legacy.query(`UPDATE issue_statuses SET name='Ожидает досмотра',
      translations=jsonb_set(translations,'{fr,name}','"Inspection à quai"') WHERE id=$1`, [ids.status_id]);
    await legacy.query(`UPDATE workflow_schemes w SET live=jsonb_set(w.live,'{statuses}',(
      SELECT jsonb_agg(CASE WHEN e.status->>'id'=s.id::text THEN
        e.status || jsonb_build_object('name',s.name,'translations',s.translations) ELSE e.status END ORDER BY e.ordinal)
      FROM jsonb_array_elements(w.live->'statuses') WITH ORDINALITY e(status,ordinal)
    )) FROM issue_statuses s WHERE s.id=$1 AND w.project_id=s.project_id`, [ids.status_id]);
  });
  t.after(() => server.close());
  const {rows: [current]} = await server.db.pool.query(`
    SELECT i.type_id,i.priority_id,i.status_id,
      localization_constant_value(c.translations,'de','name',t.name) AS type,
      localization_constant_value(p.translations,'de','name',p.name) AS priority,
      localization_constant_value(s.translations,'de','name',s.name) AS status,
      c.translations->'de'->>'description' AS description,s.translations->'fr'->>'name' AS french
    FROM issues i JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    JOIN issue_priorities p ON p.id=i.priority_id JOIN issue_statuses s ON s.id=i.status_id WHERE i.id=$1`, [issueId]);
  assert.deepEqual(current, {
    ...originalIds, type: 'Проверка партии', priority: 'Срочно к терминалу', status: 'Ожидает досмотра',
    description: 'Wareneingang prüfen', french: 'Inspection à quai',
  });
  const {rows: [workflow]} = await server.db.pool.query<{live: WorkflowState['live']}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [projectId]);
  const renamed = workflow!.live.statuses.find(status => status.id === originalIds?.status_id);
  assert.deepEqual(renamed?.translations, {fr: {name: 'Inspection à quai'}});
});
