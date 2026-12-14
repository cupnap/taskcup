import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, Page, Project, SiteSettingsPublic, User, WorkflowState} from '@taskcup/shared';
import {mailRecipient} from '../src/modules/mail/recipient';
import {renderMail} from '../src/modules/mail/template';
import {createUnconfiguredTestServer, testSetupCode} from './harness';
import {response} from './issues-fixture';

const credentials = {email: 'admin@example.test', password: 'Strong workspace password!'};
const account = {...credentials, name: 'Workspace Administrator', setupCode: testSetupCode};
const headers = {origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'};
const cyrillic = /\p{Script=Cyrillic}/u;
const visibleLabels = (result: unknown) => JSON.stringify(result, (key, value: unknown) => key === 'translations' ? undefined : value);

for (const [language, todo, task, board, workflow, visitorName] of [
  ['en', 'To Do', 'Task', 'Default board', 'Default workflow', 'Anonymous visitor'],
  ['es', 'Por hacer', 'Tarea', 'Tablero predeterminado', 'Flujo de trabajo predeterminado', 'Visitante anónimo'],
  ['de', 'Zu erledigen', 'Aufgabe', 'Standardboard', 'Standardworkflow', 'Anonymer Besucher'],
  ['id', 'Perlu Dikerjakan', 'Tugas', 'Papan bawaan', 'Alur kerja bawaan', 'Pengunjung anonim'],
  ['fa', 'آمادهٔ انجام', 'کار', 'تابلوی پیش‌فرض', 'گردش کار پیش‌فرض', 'بازدیدکنندهٔ ناشناس'],
] as const) {
  test('first setup provisions the workspace language and default names in ' + language, async t => {
    const f = await createUnconfiguredTestServer();
    t.after(() => f.close());
    const admin = await response<User>(await fetch(f.base + '/auth/setup', {
      method: 'POST', headers, body: JSON.stringify({...account, language}),
    }), 201);
    assert.equal(admin.language, language);
    assert.equal(admin.languageInherited, true);
    const settings = await response<SiteSettingsPublic>(await fetch(f.base + '/site/settings'), 200);
    assert.equal(settings.language, language);

    const login = await fetch(f.base + '/auth/login', {method: 'POST', headers, body: JSON.stringify(credentials)});
    await response(login, 200);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith('taskcup_session='))?.split(';')[0];
    assert.ok(cookie);
    const request = (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
      method, headers: {...headers, cookie}, body: body === undefined ? undefined : JSON.stringify(body),
    });

    const project = await response<Project>(await request('/projects', 'POST', {key: 'OPS', name: 'Operations'}), 201);
    const projectPath = '/projects/' + project.id;
    const issue = await response<Issue>(await request(projectPath + '/issues', 'POST', {title: 'Check the release'}), 201);
    assert.equal(issue.status.name, todo);
    assert.equal(issue.type.name, task);
    assert.doesNotMatch(JSON.stringify(issue), cyrillic);

    const {items: [defaultBoard]} = await response<Page<Board>>(await request(projectPath + '/boards'), 200);
    assert.equal(defaultBoard?.name, board);
    const layout = await response<Board>(await request('/boards/' + defaultBoard!.id), 200);
    assert.equal(layout.columns[0]?.name, todo);
    assert.doesNotMatch(JSON.stringify(layout), cyrillic);
    const {live} = await response<WorkflowState>(await request(projectPath + '/workflow'), 200);
    assert.equal(live.statuses[0]?.name, todo);
    assert.equal(live.workflows[0]?.name, workflow);
    assert.doesNotMatch(visibleLabels(live), cyrillic);

    for (const path of ['/admin/issue-config/types', '/admin/issue-config/priorities', '/admin/issue-config/resolutions',
      '/admin/issue-config/link-types', '/permissions/schemes', '/permissions/directory/roles',
      projectPath + '/issue-config', projectPath + '/notification-scheme']) {
      const result = await response(await request(path), 200);
      assert.doesNotMatch(visibleLabels(result), cyrillic, path);
    }

    const templateProject = await response<Project>(await request('/projects', 'POST', {
      key: 'TPL', name: 'Template project', templateId: 'bug-tracking',
    }), 201);
    const templateWorkflow = await response<WorkflowState>(await request('/projects/' + templateProject.id + '/workflow'), 200);
    assert.doesNotMatch(JSON.stringify(templateWorkflow), cyrillic);
    if (language === 'es') {
      const {items} = await response<Page<{id: string; name: string}>>(await request('/projects/templates?limit=100'), 200);
      assert.equal(items.find(template => template.id === 'bug-tracking')?.name, 'Seguimiento de errores');
      assert.equal(templateWorkflow.live.statuses[0]?.name, 'Notificado');
      const {rows: roles} = await f.db.pool.query('SELECT name FROM permission_roles ORDER BY id');
      assert.deepEqual(roles.map(role => role.name), ['Administrador', 'Miembro', 'Observador']);
      const {rows: [link]} = await f.db.pool.query("SELECT name,outward,inward FROM issue_link_types WHERE outward_key='blocks'");
      assert.deepEqual(link, {name:'Bloquea',outward:'bloquea',inward:'bloqueada por'});
      const {rows: [scheme]} = await f.db.pool.query("SELECT name FROM permission_schemes WHERE id='00000000-0000-4000-8000-000000000001'");
      assert.equal(scheme?.name, 'Predeterminado');
      await response(await request('/profile', 'PATCH', {language:'ru'}), 200);
      const saved = await response<User>(await request('/profile'), 200);
      assert.equal(saved.language, 'ru');
      assert.equal(saved.languageInherited, false);
      assert.equal((await response<SiteSettingsPublic>(await fetch(f.base + '/site/settings'), 200)).language, 'es');
      await response(await request('/profile', 'PATCH', {language:null}), 200);
    }

    const csv = await request('/query/export?format=csv&fields=all');
    assert.equal(csv.status, 200);
    const exported = await csv.text();
    assert.match(exported, /Check the release/);
    assert.doesNotMatch(exported, cyrillic);

    await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
    const {rows: [visitor]} = await f.db.pool.query<{name: string}>('SELECT name FROM users WHERE anonymous_author');
    assert.ok(visitor);
    assert.equal(visitor.name, visitorName);

    const recipient = await mailRecipient(f.db.pool, admin.id);
    assert.ok(recipient);
    assert.equal(recipient.language, language);
    const mail = renderMail({language: recipient.language, zone: recipient.zone, digest: false, groups: [{
      title: issue.title, url: 'https://taskcup.example.test/browse/' + issue.key, at: new Date(), counts: {created: 1},
    }]});
    assert.doesNotMatch(JSON.stringify(mail), cyrillic);
    if (language === 'es') assert.match(mail.text, /Incidencia creada/);
  });
}

test('setup defaults to English when the request omits a language', async t => {
  const f = await createUnconfiguredTestServer();
  t.after(() => f.close());
  const initial = await response<SiteSettingsPublic>(await fetch(f.base + '/site/settings'), 200);
  assert.equal(initial.language, 'en');
  const admin = await response<User>(await fetch(f.base + '/auth/setup', {
    method: 'POST', headers, body: JSON.stringify(account),
  }), 201);
  assert.equal(admin.language, 'en');
  const settings = await response<SiteSettingsPublic>(await fetch(f.base + '/site/settings'), 200);
  assert.equal(settings.language, 'en');
});
