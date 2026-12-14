import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {documentToText, type RichDocument} from '@taskcup/shared';
import type {Issue, IssueComment, IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const restrictedBody = 'Внутренний расчёт по переносу комплектации в Нижний Новгород.\n\n' + 'Сверка накладных продолжается. '.repeat(60).trimEnd();

test('role visibility filters direct access, activity, and historical text after a comment is made public', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Распределение комплектов'}), 201);
  const path = '/issues/' + issue.key;
  const {id} = await response<IssueComment>(await f.request(f.member, path+'/comments', 'POST', {
    body:restrictedBody, visibility:{type:'role',id:'member'},
  }), 201);
  const url = path+'/comments/'+id;
  assert.equal((await response<IssueComment>(await f.request(f.member,url),200)).body,restrictedBody.trim());
  const hidden = await f.request(f.viewer,url);
  const absent = await f.request(f.viewer,path+'/comments/'+randomUUID());
  assert.equal(hidden.status,404);
  assert.equal(absent.status,404);
  assert.deepEqual(await hidden.json(),await absent.json());
  await rejected(await f.request(f.admin,url,'PATCH',{body:'Чужая правка',version:1}),404,'NOT_FOUND');
  assert.deepEqual((await response<Page<IssueComment>>(await f.request(f.viewer,path+'/comments'),200)).items,[]);
  const saved = await response<IssueComment>(await f.request(f.member,url,'PATCH',{
    body:'Обновлённый график утверждён.',visibility:{type:'public'},version:1,
  }),200);
  assert.equal(saved.version,2);
  assert.equal((await response<IssueComment>(await f.request(f.viewer,url),200)).body,saved.body);
  assert.equal((await response<Page<IssueHistory>>(await f.request(f.viewer,path+'/history'),200)).items.some(h => h.field.startsWith('comment')),false);
  assert.equal((await response<Page<IssueHistory>>(await f.request(f.member,path+'/history'),200)).items.some(h => h.field === 'commentBody.'+id && documentToText(h.before as RichDocument).includes('Нижний Новгород')),true);
});

test('internal notes and explicit groups use live membership and reject invalid or unavailable audiences', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка тарифа перевозчика'}),201);
  const path = '/issues/'+issue.key+'/comments';
  const add = (visibility: unknown) => f.request(f.member,path,'POST',{body:restrictedBody,visibility});
  const {id:internal} = await response<IssueComment>(await add({type:'internal'}),201);
  await response(await f.request(f.admin,path+'/'+internal),200);
  await rejected(await f.request(f.viewer,path+'/'+internal),404,'NOT_FOUND');
  await rejected(await add({type:'group',id:'мусор'}),400,'INVALID_INPUT');
  await rejected(await add({type:'role',id:'нет-такой-роли'}),400,'INVALID_INPUT');
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Аудит отгрузок') RETURNING id");
  await rejected(await add({type:'group',id:group!.id}),404,'NOT_FOUND');
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',[group!.id,f.member.id,f.viewer.id]);
  const {id:grouped} = await response<IssueComment>(await add({type:'group',id:group!.id}),201);
  assert.equal((await response<IssueComment>(await f.request(f.viewer,path+'/'+grouped),200)).body,restrictedBody.trim());
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.viewer.id]);
  await rejected(await f.request(f.viewer,path+'/'+grouped),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,path+'/'+grouped),404,'NOT_FOUND');
});

test('reopening a note protects the historical revision created while tightening visibility',async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить смету ремонта'}),201);
  const path = '/issues/'+issue.key;
  const comment = await response<IssueComment>(await f.request(f.member,path+'/comments','POST',{body:'Ожидаем решение закупок.'}),201);
  const target = path+'/comments/'+comment.id;
  const privateText = 'Закрытая ставка подрядчика по ремонтным работам';
  await response(await f.request(f.member,target,'PATCH',{version:1,body:privateText,visibility:{type:'internal'}}),200);
  await response(await f.request(f.admin,target,'GET'),200);
  await rejected(await f.request(f.viewer,target,'GET'),404,'NOT_FOUND');
  await response(await f.request(f.member,target,'PATCH',{version:2,body:'Работы согласованы.',visibility:{type:'public'}}),200);
  const allowed = await response<Page<IssueHistory>>(await f.request(f.member,path+'/history'),200);
  const denied = await response<Page<IssueHistory>>(await f.request(f.viewer,path+'/history'),200);
  assert.match(JSON.stringify(allowed),new RegExp(privateText));
  assert.doesNotMatch(JSON.stringify(denied),new RegExp(privateText));
});
