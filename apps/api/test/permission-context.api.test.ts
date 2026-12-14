import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Project} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('a delegate with only permissions.manage can open the project permission settings', async t => {
  const f=await issueFixture(t), path='/projects/'+f.main.id;
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,$1) WHERE action='permissions.manage'",
    ['user:'+f.outsider.id]);
  await rejected(await f.request(f.outsider,path),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,path+'/settings'),404,'NOT_FOUND');
  const project=await response<Project>(await f.request(f.outsider,path+'/permissions/context'),200);
  assert.equal(project.id,f.main.id);
  assert.deepEqual(project.actions,['permissions.manage']);
  await rejected(await f.request(f.viewer,path+'/permissions/context'),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider,'/projects/'+randomUUID()+'/permissions/context'),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,'/projects/мусор/permissions/context'),400,'INVALID_INPUT');
  await rejected(await f.request(f.outsider,path+'/permissions/context?bad=1'),400,'INVALID_INPUT');
});

test('permission check resolves a visible issue key and accepts the existing UUID input', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить ведомость со складом'}), 201);
  const other = await f.project('QA');
  const privateIssue = await response<Issue>(await f.request(f.admin, '/projects/' + other.id + '/issues', 'POST', {title: 'Внутренняя проверка'}), 201);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author'] WHERE action='issue.edit'");
  const check = (input: Record<string, string>) =>
    f.request(f.admin, '/projects/' + f.main.id + '/permissions/explain?' + new URLSearchParams({
      action: 'issue.edit', userId: f.member.id, ...input,
    }));
  const allowed = {allowed: true, matched: ['author'], principals: ['author'], reason: 'granted'};
  assert.deepEqual(await response(await check({issueKey: issue.key.toLowerCase()}), 200), allowed);
  assert.deepEqual(await response(await check({issueId: issue.id}), 200), allowed);
  assert.deepEqual(await response(await check({issueKey: issue.key, userId: f.viewer.id}), 200),
    {allowed: false, matched: [], principals: ['author'], reason: 'no-match'});
  await rejected(await check({issueKey: 'SHIP-999'}), 404, 'NOT_FOUND');
  await rejected(await check({issueKey: privateIssue.key}), 404, 'NOT_FOUND');
  await rejected(await check({issueKey: 'мусор-31'}), 400, 'INVALID_INPUT');
  await rejected(await check({issueKey: issue.key, issueId: issue.id}), 400, 'INVALID_INPUT');
});
