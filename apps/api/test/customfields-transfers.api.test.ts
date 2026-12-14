import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldContext, CustomFieldDefinition, Issue, IssueOptions, Page, WorkflowState} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {issueFixture, rejected, response} from './issues-fixture';

type Transfer = {id:string; fieldId:string; state:string; total:number; processed:number; errorCode:string | null};

async function waitForTransfer(check: () => Promise<Response>) {
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    const job = await response<Transfer>(await check(), 200);
    if (job.state === 'completed') return job;
    assert.notEqual(job.state, 'failed', job.errorCode ?? undefined);
    await delay(60);
  }
  assert.fail('field transfer did not complete');
}

test('a queued choice transfer rejects new uses, resumes after contention, records history and emits one event', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Место передачи', kind: 'checkboxes', options: ['У стойки регистрации', 'Зона погрузки', 'Склад'],
  }), 201);
  const [source, target, kept] = field.options;
  const value = (selected: string[]) => ({customFields: {[field.id]: selected}});
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Коробки для курьера', extensions: value([source!.id, kept!.id, target!.id]),
  }), 201);
  const action = fields + '/' + field.id + '/transfers';
  const input = {operation:'delete-option', optionId:source!.id, targetId:target!.id};

  const blocker = await f.db.pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
  const stopBlocking = async () => {
    await blocker.query('ROLLBACK');
    blocker.release();
  };
  let job: Transfer;
  let replacementWorker: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    job = await response<Transfer>(await f.request(f.admin, action, 'POST', input), 202);
    assert.equal(job.total, 1);
    assert.equal(job.processed, 0);
    const active = await response<Page<Transfer>>(await f.request(f.admin, fields + '/transfers'), 200);
    assert.deepEqual(active.items.map(({id,fieldId}) => ({id,fieldId})), [{id:job.id,fieldId:field.id}]);
    await rejected(await f.request(f.viewer, action, 'POST', input), 403, 'FORBIDDEN');
    await rejected(await f.request(f.outsider, action, 'POST', input), 404, 'NOT_FOUND');
    await rejected(await f.request(f.admin, action, 'POST', {...input, targetId:'мусор'}), 400, 'INVALID_INPUT');
    await rejected(await f.request(f.admin, action, 'POST', input), 409, 'CUSTOMFIELD_TRANSFER_PENDING');
    await rejected(await f.request(f.member, f.list, 'POST', {
      title: 'Повторно выбрать старую зону', extensions: value([source!.id]),
    }), 409, 'CUSTOMFIELD_TRANSFER_PENDING');
    await response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Использовать зону замены', extensions: value([target!.id]),
    }), 201);
    await f.db.pool.query('UPDATE customfield_transfers SET attempts=7 WHERE id=$1', [job.id]);
    const deadline = performance.now() + 4000;
    const current = async () => response<Transfer>(await f.request(f.admin, fields + '/transfers/' + job.id), 200);
    let status = await current();
    while (status.state !== 'failed' && performance.now() < deadline) {
      await delay(60);
      status = await current();
    }
    assert.equal(status.state, 'failed');
    assert.equal(status.errorCode, 'CUSTOMFIELD_TRANSFER_BATCH_FAILED');
    assert.equal(status.processed, 0);
    const {CustomFieldTransfers} = await import('../src/modules/customfields/transfer');
    await f.app.get(CustomFieldTransfers).onModuleDestroy();
  } finally {
    await stopBlocking();
  }
  try {
    replacementWorker = await createApp();
    await replacementWorker.listen(0, '127.0.0.1');
    const progress = fields + '/transfers/' + job.id;
    await rejected(await f.request(f.outsider, progress), 404, 'NOT_FOUND');
    await rejected(await f.request(f.admin, fields + '/transfers/' + randomUUID()), 404, 'NOT_FOUND');
    await rejected(await f.request(f.viewer, progress + '/retry', 'POST'), 403, 'FORBIDDEN');
    await response<Transfer>(await f.request(f.admin, progress + '/retry', 'POST'), 202);
    const completed = await waitForTransfer(() => f.request(f.admin, progress));
    assert.equal(completed.processed, 1);
    assert.equal(completed.errorCode, null);
    const moved = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
    assert.deepEqual(moved.extensions?.customFields, value([target!.id, kept!.id]).customFields);
    const {rows} = await f.db.pool.query<{history:number;events:number}>(`
      SELECT (SELECT count(*)::int FROM issue_history WHERE issue_id=$1 AND field=$2 AND old_value::text LIKE '%стойки регистрации%') AS history,
        (SELECT count(*)::int FROM outbox_events WHERE type='customfields.definition.changed' AND payload->>'fieldId'=$3) AS events`,
    [issue.id, 'customFields.' + field.id, field.id]);
    assert.deepEqual(rows, [{history:1, events:1}]);
  } finally {
    await replacementWorker?.close();
  }
});

test('deleting a used context can replace or clear its existing values', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Режим доставки', kind: 'select', options: ['Обычный рейс'],
  }), 201);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find((type) => type.name === 'Баг')!;
  const path = fields + '/' + field.id;
  for (const replacement of [field.options[0]!.id, null]) {
    const context = await response<CustomFieldContext>(await f.request(f.admin, path + '/contexts', 'POST', {
      name: 'Доставка возврата', typeIds: [bug.id], options: ['Экспресс возврат'],
    }), 201);
    const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Возврат контейнера', typeId: bug.id, extensions: {customFields: {[field.id]:context.options[0]!.id}},
    }), 201);
    await rejected(await f.request(f.admin, path + '/contexts/' + context.id, 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
    await rejected(await f.request(f.admin, path + '/transfers', 'POST', {
      operation:'delete-context', contextId:context.id, targetId:randomUUID(),
    }), 400, 'INVALID_INPUT');
    const queued = await response<Transfer>(await f.request(f.admin, path + '/transfers', 'POST', {
      operation:'delete-context', contextId:context.id, targetId:replacement,
    }), 202);
    const done = await waitForTransfer(() => f.request(f.admin, fields + '/transfers/' + queued.id));
    assert.equal(done.total, 1);
    assert.equal(done.processed, 1);
    const read = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
    const values = read.extensions?.customFields as Record<string, unknown> | undefined;
    assert.equal(values?.[field.id], replacement ?? undefined);
    await rejected(await f.request(f.admin, path + '/contexts/' + context.id, 'DELETE'), 404, 'NOT_FOUND');
  }
});

test('field transfer progress follows issue visibility after restrictions change', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name:'Диспетчерский код',kind:'text'}), 201);
  const create = async (title: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title, extensions:{customFields:{[field.id]:title}},
  }), 201);
  const open = await create('Открытый рейс');
  const secret = await create('Перевозка по претензии');
  const levels = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id:string}>(await f.request(f.admin, levels, 'POST', {
    name:'Диспетчер', principals:['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId:level.id}), 204);
  await response(await f.request(f.admin, levels + '/' + level.id, 'PATCH', {principals:['user:' + f.member.id]}), 200);
  await rejected(await f.request(f.admin, '/issues/' + secret.key), 404, 'NOT_FOUND');
  const job = await response<Transfer>(await f.request(f.admin, fields + '/' + field.id + '/transfers', 'POST', {
    operation:'delete-field',
  }), 202);
  assert.equal(job.total, 1);
  const progress = () => f.request(f.admin, fields + '/transfers/' + job.id);
  const complete = await waitForTransfer(progress);
  assert.equal(complete.total, 1);
  assert.equal(complete.processed, 1);
  const result = await response<Issue>(await f.request(f.member, '/issues/' + secret.key), 200);
  assert.equal(result.extensions?.customFields, undefined);
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + open.key), 200)).extensions?.customFields, undefined);
  await response(await f.request(f.admin, levels + '/' + level.id, 'PATCH', {principals:['role:admin']}), 200);
  const nowVisible = await response<Transfer>(await progress(), 200);
  assert.equal(nowVisible.total, 2);
  assert.equal(nowVisible.processed, 2);
});

test('workflow publication and field retirement cannot commit a dangling field reference', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const workflow = '/projects/' + f.main.id + '/workflow';
  const draftWith = async (fieldId: string) => {
    const state = await response<WorkflowState>(await f.request(f.admin, workflow), 200);
    const scheme = structuredClone(state.live);
    scheme.workflows[0]!.transitions[0]!.screenFields = [fieldId];
    return response<WorkflowState>(await f.request(f.admin, workflow + '/draft', 'PUT', {version:state.version, scheme}), 200);
  };
  const transfer = (fieldId: string) => f.request(f.admin, fields + '/' + fieldId + '/transfers', 'POST', {operation:'delete-field'});
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name:'Акт согласования', kind:'text',
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'Подписать акт', extensions:{customFields:{[field.id]:'Распоряжение диспетчера'}},
  }), 201);
  const draft = await draftWith(field.id);
  const blocker = await f.db.pool.connect();
  let job: Transfer;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
    job = await response<Transfer>(await transfer(field.id), 202);
    await rejected(await f.request(f.admin, workflow + '/publish', 'POST', {version:draft.version}), 400, 'WORKFLOW_FIELD_CONTEXT');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await waitForTransfer(() => f.request(f.admin, fields + '/transfers/' + job.id));
  const permanent = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name:'Протокол согласования', kind:'text',
  }), 201);
  const next = await draftWith(permanent.id);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version:next.version}), 200);
  await rejected(await transfer(permanent.id), 409, 'CUSTOMFIELD_IN_USE');
});
