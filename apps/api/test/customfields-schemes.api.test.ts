import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldConfiguration, CustomFieldDefinition, CustomFieldScheme, Issue, IssueOptions, Page, WorkflowScheme} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const configurations = '/custom-fields/configurations';
const schemes = '/custom-fields/schemes';
const fields = (projectId: string) => '/projects/' + projectId + '/custom-fields';

test('field configuration schemes reuse managed type mappings and enforce required, hidden and renderer rules', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const second = await f.project('YARD');
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find(({name}) => name === 'Баг')!;
  const {rows: [catalogue]} = await f.db.pool.query<{id: string}>('SELECT catalogue_id AS id FROM issue_types WHERE id=$1', [bug.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.outsider, '/custom-fields', 'POST', {
    name: 'Условия оформления груза', kind: 'textarea', description: 'Инструкция к исходному документу',
  }), 201);

  const createConfig = (data: unknown) => f.request(f.outsider, configurations, 'POST', data);
  const required = await response<CustomFieldConfiguration>(await createConfig({
    name: 'Оформление накладных',
    rules: [{fieldId: field.id, required: true, renderer: 'plain', description: 'Условия для типовой накладной'}],
  }), 201);
  const hidden = await response<CustomFieldConfiguration>(await createConfig({
    name: 'Разбор дефекта',
    rules: [{fieldId: field.id, hidden: true}],
  }), 201);
  await rejected(await createConfig({name: 'оформление накладных'}), 409, 'CONFLICT');
  await rejected(await createConfig({name: 'Повтор поля', rules: [{fieldId: field.id}, {fieldId: field.id}]}),
    400, 'INVALID_INPUT');
  await rejected(await createConfig({name: 'Нельзя заполнить', rules: [{fieldId: field.id, required: true, hidden: true}]}),
    400, 'INVALID_INPUT');
  await rejected(await createConfig({name: 'Устаревшее поле', rules: [{fieldId: randomUUID()}]}), 404, 'NOT_FOUND');

  const first = await response<Page<CustomFieldConfiguration>>(await f.request(f.outsider, configurations + '?limit=1'), 200);
  assert.ok(first.nextCursor);
  const next = await response<Page<CustomFieldConfiguration>>(await f.request(f.outsider, configurations + '?limit=1&cursor=' + first.nextCursor), 200);
  assert.deepEqual(new Set([first.items[0]?.id, next.items[0]?.id]), new Set([required.id, hidden.id]));
  const ruleRoute = configurations + '/' + required.id;
  const edit = await response<CustomFieldConfiguration>(
    await f.request(f.outsider, ruleRoute, 'PATCH', {description: 'Проверяется отделом документации'}), 200,
  );
  assert.deepEqual(edit.rules, required.rules);

  const schemeInput = {
    name: 'Документы на отгрузку', defaultConfigurationId: required.id,
    mappings: [{typeId: bug.id, configurationId: hidden.id}],
  };
  const scheme = await response<CustomFieldScheme>(await f.request(f.outsider, schemes, 'POST', schemeInput), 201);
  assert.deepEqual(scheme.mappings, [{typeId: catalogue!.id, configurationId: hidden.id}]);
  const url = schemes + '/' + scheme.id;
  await rejected(await f.request(f.outsider, url, 'PATCH', {
    mappings: [...schemeInput.mappings, {typeId: catalogue!.id, configurationId: required.id}],
  }), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, url, 'PATCH', {defaultConfigurationId: randomUUID()}), 404, 'NOT_FOUND');

  for (const projectId of [f.main.id, second.id]) {
    const assignment = fields(projectId) + '/scheme';
    await rejected(await f.request(f.admin, assignment + '/options'), 403, 'FORBIDDEN');
    await rejected(await f.request(f.admin, assignment, 'PUT', {schemeId: scheme.id}), 403, 'FORBIDDEN');
    await rejected(await f.request(f.outsider, assignment, 'PUT', {schemeId: 'нет'}), 400, 'INVALID_INPUT');
    await rejected(await f.request(f.outsider, fields(randomUUID()) + '/scheme', 'PUT', {schemeId: scheme.id}), 404, 'NOT_FOUND');
    const items = await response<Page<{id: string}>>(await f.request(f.outsider, assignment + '/options'), 200);
    assert.deepEqual(items.items.map(({id}) => id), [scheme.id]);
    const assigned = await response<{schemeId: string}>(await f.request(f.outsider, assignment, 'PUT', {schemeId: scheme.id}), 200);
    assert.equal(assigned.schemeId, scheme.id);
    const projectBase = '/projects/' + projectId;
    const local = await response<IssueOptions>(await f.request(f.admin, projectBase + '/issue-options'), 200);
    const localBug = local.types.find(({name}) => name === bug.name)!;
    const normal = local.types.find(({isDefault}) => isDefault)!;
    const effective = await response<Page<CustomFieldDefinition>>(
      await f.request(f.admin, fields(projectId) + '?typeId=' + normal.id), 200,
    );
    assert.equal(effective.items[0]?.renderer, 'plain');
    assert.equal(effective.items[0]?.description, required.rules[0]?.description);
    assert.equal(effective.items[0]?.required, true);

    const create = (typeId: string) => f.request(f.admin, projectBase + '/issues', 'POST', {title: 'Сверить реестр', typeId});
    await rejected(await create(normal.id), 422, 'CUSTOMFIELD_REQUIRED');
    const exempt = await response<Issue>(await create(localBug.id), 201);
    assert.equal(exempt.extensions?.customFields, undefined);
    const diagnostic = fields(projectId) + '/' + field.id + '/visibility';
    assert.equal((await response<{reason: string}>(await f.request(f.admin, diagnostic + '?typeId=' + localBug.id), 200)).reason, 'hidden');
    await rejected(await f.request(f.member, diagnostic + '?typeId=' + localBug.id), projectId === f.main.id ? 403 : 404,
      projectId === f.main.id ? 'FORBIDDEN' : 'NOT_FOUND');
    await rejected(await f.request(f.admin, diagnostic + '?typeId=мусор'), 400, 'INVALID_INPUT');
  }
  await f.db.pool.query('UPDATE issue_type_catalogue SET retired_at=now() WHERE id=$1', [catalogue!.id]);
  const retained = await response<CustomFieldScheme>(await f.request(f.outsider, url, 'PATCH', {mappings: scheme.mappings}), 200);
  assert.deepEqual(retained.mappings, scheme.mappings);
  await rejected(await f.request(f.outsider, schemes, 'POST', {
    ...schemeInput, name: 'Новая схема со снятым типом', mappings: scheme.mappings,
  }), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, url, 'DELETE'), 409, 'CONFLICT');
  await rejected(await f.request(f.outsider, ruleRoute, 'DELETE'), 409, 'CONFLICT');
  for (const projectId of [f.main.id, second.id])
    await response(await f.request(f.outsider, fields(projectId) + '/scheme', 'PUT', {schemeId: null}), 200);
  await response(await f.request(f.outsider, url, 'DELETE'), 204);
  await response(await f.request(f.outsider, ruleRoute, 'DELETE'), 204);
  await rejected(await f.request(f.outsider, ruleRoute), 404, 'NOT_FOUND');
});

test('assigning a scheme concurrently with hiding a published workflow field rolls one change back', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields(f.main.id), 'POST', {
    name: 'Причина утверждения', kind: 'textarea',
  }), 201);
  const {rows: [workflow]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id],
  );
  workflow!.live.workflows[0]!.transitions[0]!.screenFields = [field.id];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, workflow!.live]);

  const base = await response<CustomFieldConfiguration>(
    await f.request(f.outsider, configurations, 'POST', {name: 'Поля экспертизы'}), 201,
  );
  const scheme = await response<CustomFieldScheme>(await f.request(f.outsider, schemes, 'POST', {
    name: 'Экспертиза', defaultConfigurationId: base.id,
  }), 201);
  const assignment = fields(f.main.id) + '/scheme';
  const config = configurations + '/' + base.id;
  const hideField = () => f.request(f.outsider, config, 'PATCH', {rules: [{fieldId: field.id, hidden: true}]});
  const assignScheme = () => f.request(f.outsider, assignment, 'PUT', {schemeId: scheme.id});
  const results = await Promise.all([hideField(), assignScheme()]);
  const failed = results.filter(({status}) => status !== 200);
  assert.equal(failed.length, 1);
  await rejected(failed[0]!, 409, 'CUSTOMFIELD_IN_USE');
  const current = await response<{schemeId: string | null}>(await f.request(f.admin, assignment), 200);
  const configured = await response<CustomFieldConfiguration>(await f.request(f.outsider, config), 200);
  assert.notEqual(current.schemeId === scheme.id, configured.rules.some(({hidden}) => hidden));
});

test('a blocked field configuration edit leaves unrelated issue creation responsive', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const config = await response<CustomFieldConfiguration>(
    await f.request(f.outsider, configurations, 'POST', {name: 'Сверка поступлений'}), 201,
  );
  const unrelated = await f.project('YARD');
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM customfield_configurations WHERE id=$1 FOR UPDATE', [config.id]);
    const edit = f.request(f.outsider, configurations + '/' + config.id, 'PATCH', {name: 'Реестр грузов'});
    const release = setTimeout(() => {void blocker.query('COMMIT');}, 2000);
    const samples: number[] = [];
    try {
      let blocked = false;
      for (let n = 0; n < 50 && !blocked; n++) {
        blocked = !!(await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%UPDATE customfield_configurations%'`)).rowCount;
        if (!blocked) await delay(20);
      }
      assert.ok(blocked, 'configuration edit must be waiting on the held row lock');
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        await response(await f.request(f.admin, '/projects/' + unrelated.id + '/issues', 'POST', {title: 'Приём груза ' + i}), 201);
        samples.push(performance.now() - start);
      }
    } finally {
      clearTimeout(release);
      await blocker.query('COMMIT');
      await response(await edit, 200);
    }
    const p95 = Math.max(...samples);
    console.log('unrelated creates during a blocked scheme edit p95', p95.toFixed(2), 'ms');
    assert.ok(p95 < 300, 'issue creation waited ' + p95 + ' ms for field configuration');
  } finally {
    blocker.release();
  }
});
