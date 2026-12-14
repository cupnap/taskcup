import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {documentReferences, mentionToken, type Issue, type IssueOptions} from '@taskcup/shared';
import {issuedChallenge, solveChallenge} from './fixtures/login-proof';
import {issueFixture, rejected, response} from './issues-fixture';

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const templates = '/projects/' + f.main.id + '/issue-ops/templates';
  const typeId = types.find(type => type.isDefault)!.id;
  return {...f, templates, path:templates + '/' + typeId, typeId};
}

test('description template rejects unavailable mentions at save and leaves the previous template intact', async t => {
  const f = await setup(t);
  const description = 'Уточнить время отгрузки у ' + mentionToken(f.member.id);
  const body = {typeId:f.typeId, description};
  await rejected(await f.request(f.viewer,f.path,'PUT',{description}),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider,f.path,'PUT',{description}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,f.path,'PUT',{description:42}),400,'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.admin,f.path,'PUT',{description}),200),body);
  const missing = await f.request(f.admin,f.path,'PUT',{description:mentionToken(randomUUID())});
  const outside = await f.request(f.admin,f.path,'PUT',{description:mentionToken(f.outsider.id)});
  assert.equal(missing.status,404);
  assert.equal(outside.status,404);
  assert.deepEqual(await missing.json(),await outside.json());
  assert.deepEqual(await response(await f.request(f.admin,f.templates),200),[body]);
});

test('description template retains addressable mentions and degrades only unavailable inherited references to text', async t => {
  const f = await setup(t);
  const first = mentionToken(f.member.id);
  const second = mentionToken(f.viewer.id);
  const description = 'Приёмка паллет.\n\nСверить накладную с ' + first + ' и ' + second + '.';
  await response(await f.request(f.admin,f.path,'PUT',{description}),200);
  const normal = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз из Вены'}),201);
  assert.deepEqual(documentReferences(normal.descriptionDocument).mentionIds,[f.member.id,f.viewer.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.viewer.id]);
  const created = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз из Бремена'}),201);
  assert.equal(created.description,description.replace(second,'@…'));
  assert.deepEqual(documentReferences(created.descriptionDocument).mentionIds,[f.member.id]);
  assert.deepEqual(created.mentions?.map(({id}) => id),[f.member.id]);
  await rejected(await f.request(f.admin,f.list,'POST',{title:'Явное упоминание',description:second}),400,'INVALID_INPUT');
  const explicit = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Без шаблона',description:''}),201);
  assert.equal(explicit.description,'');
});

test('description template checks current actor directory and destination issue security independently', async t => {
  const f = await setup(t);
  const mention = mentionToken(f.viewer.id);
  const description = 'Спросить у ' + mention;
  await response(await f.request(f.admin,f.path,'PUT',{description}),200);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Закрытая приёмка',principals:['role:admin'],
  }),201);
  const restricted = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Поставщик под проверкой',securityLevelId:level.id,
  }),201);
  assert.equal(restricted.description,'Спросить у @…');
  assert.deepEqual(documentReferences(restricted.descriptionDocument).mentionIds,[]);

  await f.db.pool.query(`UPDATE permission_rules SET principals=array_remove(principals,'role:member')
    WHERE action='project.members.view'`);
  assert.deepEqual(await response(await f.request(f.member,f.templates),200),[
    {typeId:f.typeId,description:'Спросить у @…'},
  ]);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Запрос перевозчика'}),201);
  assert.equal(issue.description,'Спросить у @…');
  assert.deepEqual(documentReferences(issue.descriptionDocument).mentionIds,[]);
});

test('anonymous creation still accepts a description template with signed-in recipients after proof of work', async t => {
  const f = await setup(t);
  const description = 'Проверить у ' + mentionToken(f.member.id);
  await response(await f.request(f.admin,f.path,'PUT',{description}),200);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'anyone')
    WHERE action IN ('project.view','issue.view','issue.create')`);
  assert.deepEqual(await response(await fetch(f.base+f.templates),200),[
    {typeId:f.typeId,description:'Проверить у @…'},
  ]);
  const post = (path: string, body: unknown) => fetch(f.base+path,{method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},body:JSON.stringify(body)});
  const captcha = await solveChallenge(await issuedChallenge(await post(f.list+'/captcha',{})));
  const issue = await response<Issue>(await post(f.list,{title:'Найден повреждённый груз',captcha}),201);
  assert.equal(issue.description,'Проверить у @…');
  assert.deepEqual(documentReferences(issue.descriptionDocument).mentionIds,[]);
});
