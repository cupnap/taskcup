import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const input = (id: string) => ({
  name: 'Перевозка лекарств · зима',
  sources: [{kind: 'project', id}],
});

type Plan = ReturnType<typeof input> & {id: string; version: number; canManage: boolean};

test('plan sources respect project visibility and shared readers cannot overwrite plan settings', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('FREIGHT', f.outsider);
  const plan = await response<Plan>(await f.request(f.admin, '/plans', 'POST', input(f.main.id)), 201);
  const url = '/plans/' + plan.id;
  assert.deepEqual(plan.sources, input(f.main.id).sources);
  assert.equal(plan.version, 1);
  assert.equal(plan.canManage, true);

  const unavailable = async (path: string) => response(await f.request(f.viewer, path), 404);
  assert.deepEqual(await unavailable(url), await unavailable('/plans/' + randomUUID()));
  const denied = async (id: string) => response(await f.request(f.admin, '/plans', 'POST', input(id)), 404);
  assert.deepEqual(await denied(hidden.id), await denied(randomUUID()));

  const shared = await response<Plan>(await f.request(f.admin, url, 'PATCH', {
    version: plan.version, access: 'authenticated',
  }), 200);
  const asViewer = await response<Plan>(await f.request(f.viewer, url), 200);
  assert.equal(asViewer.name, plan.name);
  assert.equal(asViewer.canManage, false);
  assert.deepEqual(asViewer.sources, plan.sources);
  const asOutsider = await response<Plan>(await f.request(f.outsider, url), 200);
  assert.deepEqual(asOutsider.sources, []);
  await rejected(await f.request(f.viewer, url, 'PATCH', {version: shared.version, name: 'Другая сводка'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, url, 'PATCH', {version: plan.version, name: 'Устаревшее имя'}), 409, 'CONFLICT');
  await rejected(await f.request(f.admin, url, 'PATCH', {version: shared.version, access: 'https://example.test'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, '/plans', 'POST', input('абв')), 400, 'INVALID_INPUT');
  const list = await response<Page<Plan>>(await f.request(f.viewer, '/plans?limit=1'), 200);
  assert.deepEqual(list.items.map(({id}) => id), [plan.id]);
});

test('target dates are independent of due date, validate calendar and range, and are searchable', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Замена датчика температуры', dueDate: '2028-03-20',
    extensions: {targetDates: {start: '2028-02-29', end: '2028-03-02'}},
  }), 201);
  const url = '/issues/' + issue.key;
  const card = await response<Issue>(await f.request(f.viewer, url), 200);
  assert.deepEqual(card.extensions?.targetDates, {start: '2028-02-29', end: '2028-03-02'});
  assert.equal(card.dueDate, '2028-03-20');
  await rejected(await f.request(f.admin, url, 'PATCH', {extensions: {targetDates: {start: '2027-02-29'}}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, url, 'PATCH', {extensions: {targetDates: {end: '2028-02-28'}}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, url, 'PATCH', {extensions: {targetDates: {end: null}}}), 403, 'FORBIDDEN');

  const q = encodeURIComponent('targetStart >= "2028-02-29" AND NOT (targetEnd < "2028-03-01") ORDER BY targetEnd');
  const matched = await response<Page<Issue>>(await f.request(f.admin, '/query/search?q=' + q), 200);
  assert.deepEqual(matched.items.map(({id}) => id), [issue.id]);
  const cleared = await response<Issue>(await f.request(f.member, url, 'PATCH', {extensions: {targetDates: {end: null}}}), 200);
  assert.deepEqual(cleared.extensions?.targetDates, {start: '2028-02-29', end: null});
  await rejected(await f.request(f.admin,url,'PATCH',{extensions:{targetDates:{
    end:'2028-03-10',expected:{start:'2028-02-29',end:'2028-03-02'},
  }}}),409,'CONFLICT');
  const history = await response(await f.request(f.admin, url + '/history'), 200);
  assert.match(JSON.stringify(history), /targetEnd/);
});

test('a plan owner keeps a source they can no longer read', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const storage = await f.project('STORAGE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$3,'admin'),($2,$3,'admin')",[vault.id,storage.id,f.member.id]);
  const sources = [{kind:'project',id:f.main.id},{kind:'project',id:vault.id}];
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{...input(f.main.id),sources}),201);
  const url = '/plans/' + plan.id;
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const open = await response<Plan & {sourcesIncomplete?:boolean}>(await f.request(f.member,url),200);
  assert.deepEqual(open.sources,[sources[0]]);
  assert.equal(open.sourcesIncomplete,true);
  const renamed = await response<Plan>(await f.request(f.member,url,'PATCH',{
    version:open.version,name:'Причал без сейфа',sources:open.sources,
  }),200);
  assert.deepEqual(renamed.sources,open.sources);
  await rejected(await f.request(f.member,url,'PATCH',{
    version:renamed.version,sources:[...open.sources,{kind:'project',id:storage.id}],
  }),409,'CONFLICT');
  await rejected(await f.request(f.member,url,'PATCH',{version:renamed.version,sources:[{kind:'project',id:storage.id}]}),409,'CONFLICT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const restored = await response<Plan & {sourcesIncomplete?:boolean}>(await f.request(f.member,url),200);
  assert.deepEqual(restored.sources,sources);
  assert.equal(restored.sourcesIncomplete,false);
  assert.equal(restored.version,renamed.version);
});
