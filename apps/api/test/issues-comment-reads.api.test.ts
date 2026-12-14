import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueComment, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

test('TQL, search snippets, export, and updatedBy filter hidden comments before matching',async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Акт передачи контейнеров'}),201);
  const comments = '/issues/'+issue.key+'/comments';
  const add = async (body:string,internal:boolean) => response<IssueComment>(await f.request(f.member,comments,'POST',{
    body, ...(internal ? {visibility:{type:'internal'}} : {}),
  }),201);
  const hidden = await add('Проверить стеллажи, маршрут охлаждения согласовать с подрядчиком.',true);
  const keys = async (who:typeof f.admin,q:string) => (await response<Page<{key:string; highlight?:string}>>(
    await f.request(who,'/query/search?'+new URLSearchParams({q})),200)).items;
  const match = 'comment ~ "стеллажи"';
  const updated = 'key IN updatedBy("'+f.member.id+'")';
  assert.match((await keys(f.admin,match))[0]?.highlight ?? '',/⟦стеллажи⟧/i);
  assert.deepEqual(await keys(f.viewer,match),[]);
  assert.deepEqual(await keys(f.viewer,'text ~ "охлаждение"'),[]);
  assert.deepEqual((await keys(f.viewer,'comment !~ "стеллажи" ORDER BY key')).map(row=>row.key),[issue.key]);
  assert.deepEqual((await keys(f.viewer,'comment IS EMPTY')).map(row=>row.key),[issue.key]);
  assert.deepEqual((await keys(f.admin,updated)).map(row=>row.key),[issue.key]);
  assert.deepEqual(await keys(f.viewer,updated),[]);
  const csv = (who:typeof f.admin) => f.request(who,'/query/export?'+new URLSearchParams({q:match,columns:'key,title'}));
  assert.match(await (await csv(f.admin)).text(),new RegExp(issue.key));
  assert.doesNotMatch(await (await csv(f.viewer)).text(),new RegExp(issue.key));
  const global = async (who:typeof f.admin,text:string) => (await response<Page<{highlight?:string}>>(
    await f.request(who,'/query/global?'+new URLSearchParams({text})),200)).items;
  assert.deepEqual(await global(f.viewer,'стеллажи'),[]);
  assert.match((await global(f.admin,'стеллажи'))[0]?.highlight ?? '',/⟦стеллажи⟧/i);
  await add('Проверить стеллажи, внести номера в журнал.',false);
  assert.match((await global(f.viewer,'стеллажи'))[0]?.highlight ?? '',/журнал/i);
  await response(await f.request(f.member,comments+'/'+hidden.id,'DELETE'),204);
  assert.deepEqual(await keys(f.viewer,'comment ~ "охлаждение"'),[]);
});

test('cloning and MCP keep a copied comment in its original audience',async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка стоимости простоя'}),201);
  const original = '/issues/'+issue.key;
  const note = 'Согласованный резерв на простой штабелёра.';
  const member = await issueToolClient(f,f.member);
  const admin = await issueToolClient(f,f.admin);
  const viewer = await issueToolClient(f,f.viewer);
  const comment = await member<IssueComment>('addCommentToIssue',{issueKey:issue.key,body:note,visibility:{type:'internal'}});
  assert.equal(comment.visibility.type,'internal');
  assert.deepEqual((await viewer<Page<IssueComment>>('listIssueComments',{issueKey:issue.key})).items,[]);
  assert.equal((await admin<Page<IssueComment>>('listIssueComments',{issueKey:issue.key})).items[0]?.body,note);
  const copy = await response<Issue>(await f.request(f.admin,original+'/clone','POST',{includeComments:true}),201);
  const path = '/issues/'+copy.key+'/comments';
  assert.equal((await response<Page<IssueComment>>(await f.request(f.admin,path),200)).items[0]?.body,note);
  assert.deepEqual((await response<Page<IssueComment>>(await f.request(f.viewer,path),200)).items,[]);
});


test('dashboard activity hides restricted comment creation, edits, and pins',async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовка смены на южном терминале'}),201);
  const comments = '/issues/'+issue.key+'/comments';
  const comment = await response<IssueComment>(await f.request(f.member,comments,'POST',{
    body:'Передать коды доступа к воротам начальнику смены.',visibility:{type:'internal'},
  }),201);
  const url = comments+'/'+comment.id;
  await response(await f.request(f.member,url,'PATCH',{version:1,body:'Обновлён код для ворот № 2.'}),200);
  await response(await f.request(f.member,url+'/pin','PUT'),200);
  const widget = {id:randomUUID(),kind:'activity',column:0,source:{kind:'tql',q:'project = SHIP'}};
  const board = await response<{id:string}>(await f.request(f.admin,'/dashboards','POST',{
    name:'Лента подготовки смены',widgets:[widget],share:{kind:'all'},
  }),201);
  const data = async (who:typeof f.admin) => (await response<{rows:{field:string}[]}>(
    await f.request(who,'/dashboards/'+board.id+'/widgets/'+widget.id),200)).rows.map(row=>row.field);
  assert.deepEqual(await data(f.viewer),['created']);
  assert.deepEqual(await data(f.admin),['commentPin.'+comment.id,'commentBody.'+comment.id,'comment','created']);
});
