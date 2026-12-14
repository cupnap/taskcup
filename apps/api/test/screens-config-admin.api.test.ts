import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Screen} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('screen schemes reject required fields that the operation cannot set', async t => {
  const f = await issueFixture(t);
  const owner = await f.user('Администратор экранов');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  const catalogue = '/admin/screens/';
  const tabs = [{id: randomUUID(), name: 'Результат проверки', fields: ['title', 'resolutionId']}];
  const definition = {name: 'Итог согласования', description: 'Резолюция при переходе', tabs, required: []};
  const screen = await response<Screen>(await f.request(owner, catalogue + 'screens', 'POST', definition), 201);
  const transition = await response<Screen>(await f.request(owner, catalogue + 'screens', 'POST', {
    ...definition, name: 'Закрытие заявки', required: ['resolutionId'],
  }), 201);
  const scheme = {name: 'Регистрация заявок', description: '', defaultScreenId: screen.id, viewScreenId: transition.id};
  await rejected(await f.request(owner, catalogue + 'screen-schemes', 'POST', {...scheme, editScreenId: transition.id}),
    400, 'INVALID_INPUT');
  await response(await f.request(owner, catalogue + 'screen-schemes', 'POST', scheme), 201);
  const entry = catalogue + 'screens/' + screen.id;
  const update = {...definition, version: screen.version};
  await rejected(await f.request(owner, entry, 'PATCH', {...update, required: ['resolutionId']}), 409, 'SCREEN_IN_USE');
  const contenders = await Promise.all(['Первичный осмотр', 'Повторная проверка'].map(name =>
    f.request(owner, entry, 'PATCH', {...update, name})));
  assert.deepEqual(contenders.map(result => result.status).sort(), [200, 409]);
  await rejected(contenders.find(result => result.status === 409)!, 409, 'SCREEN_STALE');
  const saved = await response<Screen>(await f.request(owner, entry), 200);
  assert.equal(saved.version, screen.version + 1);
  assert.deepEqual(saved.required, []);
});
