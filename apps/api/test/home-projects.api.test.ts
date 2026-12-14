import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {MailNotices} from '../src/modules/mail';
import {WebhookProjection} from '../src/modules/webhooks';
import {issueFixture,response} from './issues-fixture';

type Home = {
  id: string; version: number; ownerId: string; name: string; status: string; following: boolean; canEdit: boolean;
  projects: {id: string}[]; goals: {id: string}[];
};

test('Home projects exist independently and protect restricted projects and linked Taskcup data', async t => {
  const f = await issueFixture(t);
  const directory = '/goals/home-projects';
  const privateProject = await f.project('COST');
  const {id: goalId} = await response<{id: string}>(await f.request(f.admin, '/projects/' + privateProject.id + '/goals', 'POST',
    {name: 'Внутренний бюджет на переоборудование'}), 201);
  const input = {name: 'Модернизация складов', description: 'Еженедельные итоги', ownerId: f.member.id, restricted: true,
    projectIds: [f.main.id,privateProject.id], goalIds: [goalId], access: [{userId: f.viewer.id, level: 'view'}]};
  const created = await response<Home>(await f.request(f.admin, directory, 'POST', input), 201);
  assert.notEqual(created.id, f.main.id);
  assert.deepEqual(created.projects.map(item => item.id).sort(), [...input.projectIds].sort());
  assert.deepEqual(created.goals.map(item => item.id), [goalId]);
  const path = directory + '/' + created.id;
  assert.deepEqual(await response(await f.request(f.outsider, path), 404),
    await response(await f.request(f.outsider, directory + '/' + randomUUID()), 404));
  await response(await f.request(f.viewer, directory + '/garbage/updates'), 400);
  const viewer = await response<Home>(await f.request(f.viewer, path), 200);
  assert.deepEqual(viewer.projects.map(item => item.id), [f.main.id]);
  assert.deepEqual(viewer.goals, []);
  assert.equal(viewer.canEdit, false);
  await response(await f.request(f.viewer, path, 'PATCH', {name: 'Подмена', version: 1}), 403);
  const owner = await response<Home>(await f.request(f.member, path), 200);
  assert.equal(owner.ownerId, f.member.id);
  assert.equal(owner.following, true);
  await response(await f.request(f.member, path, 'PATCH', {version: 1, projectIds: [privateProject.id]}), 404);
  const changes = await Promise.all([f.member,f.admin].map(actor =>
    f.request(actor, path, 'PATCH', {name: 'Ввод складов в работу', version: owner.version})));
  assert.deepEqual(changes.map(result => result.status).sort(), [200,409]);
  const {id} = await response<{id: string}>(await f.request(f.member, path + '/updates', 'POST',
    {status: 'at_risk', body: 'Срок сдвинулся на один рабочий день'}), 201);
  assert.equal((await response<Home>(await f.request(f.member, path), 200)).status, 'at_risk');
  assert.deepEqual((await response<{items: {id: string; homeProject?: boolean}[]}>(await f.request(f.member, '/goals/home'), 200))
    .items.map(item => [item.id, item.homeProject]), [[id,true]]);
  await response(await f.request(f.viewer, path + '/follow', 'PUT', {following: true}), 200);
  const viewerActor = {id:f.viewer.id,sysadmin:false,sessionId:'',language:'ru' as const};
  const message = await f.app.get(MailNotices).render('goals.home.status.published',id,viewerActor,f.db.pool);
  assert.match(message?.text ?? '', /Срок сдвинулся/);
  assert.ok(message?.text.endsWith('#status-update-' + id));
  const {rows:[event]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events
    WHERE type='goals.home.status.published' AND payload->>'updateId'=$1`, [id]);
  const projection = f.app.get(WebhookProjection);
  const contents = () => f.db.transaction(async ({client}) =>
    projection.visibleObjects(client,viewerActor,await projection.reference(client,event!.id,null)));
  assert.deepEqual(await contents(), [{kind:'home-project-update',id,homeProjectId:created.id}]);
  await response(await f.request(f.viewer, path + '/updates/' + id), 200);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.viewer.id,f.main.id]);
  assert.deepEqual(await contents(),[]);
  assert.equal(await f.app.get(MailNotices).render('goals.home.status.published',id,viewerActor,f.db.pool),undefined);
  await f.db.pool.query('DELETE FROM policy_guests WHERE user_id=$1',[f.viewer.id]);
  const current = await response<Home>(await f.request(f.member, path), 200);
  await response(await f.request(f.member, path, 'PATCH', {version: current.version, access: []}), 200);
  assert.deepEqual((await response<{items: unknown[]}>(await f.request(f.viewer, '/goals/home'), 200)).items, []);
  assert.deepEqual((await response<{items: unknown[]}>(await f.request(f.viewer, directory), 200)).items, []);
  assert.deepEqual(await contents(),[]);
  assert.equal(await f.app.get(MailNotices).render('goals.home.status.published',id,viewerActor,f.db.pool),undefined);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/updates/' + id),404),
    await response(await f.request(f.viewer, path + '/updates/' + randomUUID()),404));
});
