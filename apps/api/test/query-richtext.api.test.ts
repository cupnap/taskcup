import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue } from '@taskcup/shared';
import {QueryService} from '../src/modules/query';
import { issueFixture, response } from './issues-fixture';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};

test('full-text search and highlights read the plain text of rich documents and the Markdown of legacy Markdown rows', async t => {
  const f = await issueFixture(t);
  const rich = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка стекла', description: doc(
    {type: 'heading', attrs: {level: 2}, content: [text('Хрупкий груз')]},
    p(text('Связаться с '), {type: 'mention', attrs: {id: f.member.id}}, text(' и '), text('упаковать', [{type: 'strong'}]),
      text(' витрины в '), text('пузырчатую плёнку', [{type: 'link', attrs: {href: 'https://wiki.example.test/упаковка'}}])),
    {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Не кантовать паллеты'))]},
    {type: 'table', content: [{type: 'tableRow', content: [
      {type: 'tableCell', content: [p(text('Склад'))]}, {type: 'tableCell', content: [p(text('Подольск'))]},
    ]}]},
  )}), 201);
  const legacy = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Сверка документов', description: 'Сверить **накладную** с реестром перевозчика'}), 201);
  const comments = '/issues/' + legacy.key + '/comments';
  await response(await f.request(f.member, comments, 'POST', {body: doc(p(text('Курьер привёз '), text('термоконтейнер', [{type: 'em'}])))}), 201);
  await response(await f.request(f.member, '/issues/' + rich.key + '/comments', 'POST', {body: 'Старый комментарий про _рефрижератор_'}), 201);

  async function hits(q: string) {
    return (await response<{items: {key: string; highlight: string | null}[]}>(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({q})), 200)).items;
  }
  const one = async (q: string, issue: Issue, mark: RegExp) => {
    const found = await hits(q);
    assert.deepEqual(found.map(({key}) => key), [issue.key], q);
    assert.match(found[0]!.highlight ?? '', mark, q);
    return found[0]!.highlight!;
  };
  for (const highlight of [
    await one('description ~ "кантовать"', rich, /⟦кантовать⟧/),
    await one('text ~ "упаковать витрины"', rich, /⟦упаковать⟧ ⟦витрины⟧/),
    await one('description ~ "Карандашей"', rich, /@Ведущий ⟦Карандашей⟧/),
    await one('text ~ "Подольск"', rich, /⟦Подольск⟧/),
    await one('comment ~ "термоконтейнер"', legacy, /⟦термоконтейнер⟧/),
  ]) assert.doesNotMatch(highlight, /\*\*|_|@\[|https:/);
  await one('description ~ "накладная"', legacy, /⟦накладную⟧/);
  await one('comment ~ "рефрижератор"', rich, /⟦рефрижератор⟧/);
  assert.deepEqual((await hits('description ~ "wiki"')).map(({key}) => key), []);
  assert.deepEqual((await hits('simpleText ~ "Подольск"')).map(({key}) => key), [rich.key]);
  const global = await response<{items: {key: string}[]}>(await f.request(f.viewer, '/query/global?' + new URLSearchParams({text: 'кантовать'})), 200);
  assert.deepEqual(global.items.map(({key}) => key), [rich.key]);
  assert.deepEqual((await hits('text ~ "кантовать"')).length, 1);
  assert.deepEqual((await response<{items: unknown[]}>(
    await f.request(f.outsider, '/query/search?' + new URLSearchParams({q: 'text ~ "кантовать"'})), 200)).items, []);
});

test('guest searches and highlights recheck rich description and comment mentions against the current directory', async t=>{
  const f=await issueFixture(t);
  const other=await f.project('WEST');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,f.outsider.id]);
  const mention=(id:string)=>({type:'mention',attrs:{id}});
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Вечерняя смена',
    description:doc(p(text('Пломба у '),mention(f.outsider.id),text(', проверяет '),mention(f.viewer.id)))}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{
    body:doc(p(text('Передача: '),mention(f.outsider.id),text(' сверяет пломбу'))),
  }),201);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.member.id,f.main.id]);
  type Row={key:string;highlight:string|null};
  const search=async(q:string,person=f.member)=>
    (await response<{items:Row[]}>(await f.request(person,'/query/search?'+new URLSearchParams({q})),200)).items;
  const global=async(term:string)=>(await response<{items:Row[]}>(await f.request(f.member,
    '/query/global?'+new URLSearchParams({text:term})),200)).items;
  for(const q of ['description ~ "Гобеленов"','comment ~ "Гобеленов"','text ~ "Гобеленов"','simpleText ~ "Гобеленов"'])
    assert.deepEqual((await search(q)).map(r=>r.key),[issue.key],q);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.outsider.id,other.id]);
  for(const q of ['description ~ "Гобеленов"','comment ~ "Гобеленов"','text ~ "Гобеленов"','simpleText ~ "Гобеленов"',
    'description = "Пломба у @Оператор Гобеленов, проверяет @Единый Переплётчик"'])
    assert.deepEqual(await search(q),[],q);
  assert.deepEqual(await global('Гобеленов'),[]);
  const internal=(id:string)=>({id,sysadmin:false,sessionId:''});
  const delegated=await f.db.transaction(tx=>f.app.get(QueryService).matchingIssues(tx.client,internal(f.admin.id),
    'description ~ "Гобеленов"',[f.main.id],null,50,internal(f.member.id)));
  assert.deepEqual(delegated,[]);
  for(const rows of [await search('description ~ "Пломба"'),await search('comment ~ "Пломба"'),await global('пломба')]){
    assert.deepEqual(rows.map(r=>r.key),[issue.key]);
    assert.match(rows[0]!.highlight!,/⟦пломб/iu);
    assert.doesNotMatch(rows[0]!.highlight!,/Гобеленов/u);
  }
  assert.deepEqual((await search('description ~ "Переплётчик"')).map(r=>r.key),[issue.key]);
  assert.deepEqual((await search('description ~ "Гобеленов"',f.admin)).map(r=>r.key),[issue.key]);
});
