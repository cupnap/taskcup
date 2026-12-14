import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('Russian and English search highlights inflections in issues and comments and tracks edits', async t => {
  const f = await issueFixture(t);
  const titles = ['Обновление сканеров на складе','Обновление терминала','Протокол ночной смены'];
  const items:Issue[] = [];
  for (const [index,title] of titles.entries()) items.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title, description:index === 1 ? 'На складе нашли несовместимые сканеры' : '',
  }),201));
  const comments = '/issues/'+items[2]!.key+'/comments';
  const comment = await response<{id:string;version:number}>(await f.request(f.member,comments,'POST',{
    body:'На складе заменили сканеры. The scanners were delivered to warehouses.',
  }),201);
  async function hits(q:string) {
    return (await response<{items:{key:string;highlight:string|null}[]}>(await f.request(f.member,'/query/search?'+new URLSearchParams({q})),200)).items;
  }
  const found = await hits('text ~ "склад сканер"');
  assert.deepEqual(found.map(hit => hit.key),items.map(i => i.key).reverse());
  assert.match(found[0]!.highlight!,/⟦сканеры⟧/i);
  assert.match((await hits('comment ~ "scanner warehouse"'))[0]?.highlight ?? '',/⟦warehouses⟧/i);
  for (const [field,index] of [['summary',0],['description',1],['comment',2]] as const)
    assert.deepEqual((await hits(field+' ~ "сканер"')).map(hit => hit.key),[items[index]!.key]);
  assert.deepEqual((await hits('comment !~ "scanner"')).map(hit => hit.key).sort(),items.slice(0,2).map(i => i.key));
  await response(await f.request(f.member,comments+'/'+comment.id,'PATCH',{body:'Проверили принтеры и накладные.',version:comment.version}),200);
  assert.equal((await hits('text ~ "warehouse"')).length,0);
  assert.equal((await hits('text ~ "принтер"')).length,1);
  await response(await f.request(f.member,comments+'/'+comment.id,'DELETE'),204);
  assert.equal((await hits('text ~ "принтер"')).length,0);
});

test('a disjunction highlights the field that matched each issue', async t => {
  const f = await issueFixture(t);
  for (const [title,description] of [['Сверка накладных',''],['Ревизия','Обновили сканеры на складе']])
    await response(await f.request(f.admin,f.list,'POST',{title,description}),201);
  const q = 'summary ~ "накладные" OR description ~ "сканер" ORDER BY rank';
  const page = await response<{items:{highlight:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
  assert.match(page.items[0]!.highlight,/⟦накладных⟧/);
  assert.match(page.items[1]!.highlight,/⟦сканеры⟧/);
});

test('global search matches key prefixes, title word prefixes and exact terms in comments', async t => {
  const f = await issueFixture(t);
  const titles = ['Сверка сканера в терминале', 'Уточнить штрихкод', 'Ревизия терминала'];
  for (const title of titles)
    await response(await f.request(f.admin,f.list,'POST',{title}),201);
  await response(await f.request(f.admin,'/issues/SHIP-3/comments','POST',{body:'Проверены сканеры.'}),201);
  await f.db.pool.query('UPDATE issues SET number=120 WHERE project_id=$1 AND number=2',[f.main.id]);
  async function keys(q: string) {
    const page = await response<{items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
    return page.items.map(i=>i.key).sort();
  }
  assert.deepEqual(await keys('key ~ "SHIP"'), ['SHIP-1','SHIP-120','SHIP-3']);
  assert.deepEqual(await keys('key ~ "SHIP-12"'), ['SHIP-120']);
  assert.deepEqual(await keys('globalText ~ "скан"'), ['SHIP-1']);
  assert.deepEqual(await keys('globalText ~ "канер"'), []);
  assert.deepEqual(await keys('globalText ~ "сканер"'), ['SHIP-1','SHIP-3']);
});

test('TQL keeps created order across pages even when the best comment and title have different ranks', async t => {
  const f = await issueFixture(t);
  for (const title of ['Сканер на старом терминале','Сканер нового терминала','Проверка смены'])
    await response(await f.request(f.admin,f.list,'POST',{title}),201);
  for (const body of ['Обсудили сканер при закрытии смены.','Сканер сменили, сканер настроили, сканер подключили.'])
    await response(await f.request(f.admin,'/issues/SHIP-3/comments','POST',{body}),201);
  const params = new URLSearchParams({q:'text ~ "сканер"',limit:'2'});
  type Page = {items:{key:string;highlight:string}[]; nextCursor:string; count:number};
  const page = async () => response<Page>(await f.request(f.viewer,'/query/search?'+params),200);
  const first = await page();
  assert.deepEqual(first.items.map(i=>i.key), ['SHIP-3','SHIP-2']);
  assert.match(first.items[0]!.highlight,/подключили/);
  assert.equal(first.count, 3);
  params.set('cursor',first.nextCursor);
  const last = await page();
  assert.deepEqual(last.items.map(i=>i.key), ['SHIP-1']);
  assert.equal(last.count, 3);
});

test('toolbar ranks all visible matches before taking 20 and returns the best comment snippet', async t => {
  const f = await issueFixture(t);
  const titles = ['Рефрижератор: рефрижератор на складе', 'Ремонт холодильной установки'];
  for (let n = 1; n <= 23; n++) titles.push('Проверка партии №' + n);
  for (const [index, title] of titles.entries())
    await response(await f.request(f.admin, f.list, 'POST', {
      title,
      description: index >= 2 ? 'Проверили рефрижераторы перед погрузкой.' : '',
    }), 201);
  for (const body of ['Вышка принята.', 'Вышка, вышка и ещё раз вышка: оформить накладную.'])
    await response(await f.request(f.admin, '/issues/SHIP-2/comments', 'POST', { body }), 201);
  await response(await f.request(f.admin, '/issues/SHIP-1/comments', 'POST', {
    body: 'Рефрижератор проверен механиком после разгрузки.',
  }), 201);
  const privateProject = await f.project('DEPOT');
  await response(await f.request(f.admin, '/projects/' + privateProject.id + '/issues', 'POST', {
    title: 'Рефрижератор '.repeat(8).trim(),
  }), 201);
  type Results = { items: {key: string; highlight: string | null}[] };
  async function search(text: string) {
    return response<Results>(await f.request(f.viewer, '/query/global?' + new URLSearchParams({text})), 200);
  }
  const {items} = await search('рефрижератор');
  assert.equal(items.length, 20);
  assert.equal(items[0]!.key, 'SHIP-1');
  assert.ok(items.every(i => i.key.startsWith('SHIP-')));
  assert.match(items[0]!.highlight!, /⟦рефрижератор⟧/i);
  assert.match(items[0]!.highlight!, /механиком/);
  const comment = (await search('вышка')).items;
  assert.deepEqual(comment.map(i => i.key), ['SHIP-2']);
  assert.match(comment[0]!.highlight!, /накладную/);
  assert.deepEqual((await search('абракадабра')).items, []);
  assert.equal((await search('ship-1')).items[0]!.key, 'SHIP-1');
  assert.equal((await search('рефриж')).items[0]!.key, 'SHIP-1');
  assert.deepEqual(await response(await f.request(f.outsider, '/query/global?text=SHIP'), 200), {items:[]});
  for (const query of ['', 'text=%00', 'text=SHIP&cursor=bad', 'text=' + 'я'.repeat(255)]) {
    await response(await f.request(f.viewer, '/query/global?' + query), 400);
  }
});

test('simple text retains literal substring matching in titles, descriptions and issue keys', async t => {
  const f = await issueFixture(t);
  const special = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Сверить счёт 50%_R\\18',
  }),201);
  const description = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить данные маршрута',description:'Сняты показания РЕФРИЖЕРАТОРА после выгрузки.',
  }),201);
  const other = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Сверить счёт 50XXR18',
  }),201);
  await f.db.pool.query('UPDATE issues SET number=123 WHERE id=$1',[other.id]);
  async function keys(operator: '~' | '!~', value: string) {
    const q = 'simpleText ' + operator + ' ' + JSON.stringify(value);
    const result = await response<{items:{key:string}[];count:number}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
    assert.equal(result.count,result.items.length);
    return result.items.map(({key}) => key).sort();
  }
  assert.deepEqual(await keys('~','%_r\\18'),[special.key]);
  assert.deepEqual(await keys('!~','%_r\\18'),['SHIP-123',description.key].sort());
  assert.deepEqual(await keys('~','рижер'),[description.key]);
  assert.deepEqual(await keys('~','ip-12'),['SHIP-123']);
  assert.deepEqual(await keys('~','12'),['SHIP-123']);
  await response(await f.request(f.admin,'/issues/'+description.key,'PATCH',{
    title:'Свести данные ротации',description:'Сняты показания после выгрузки.',
    descriptionVersion:description.descriptionVersion,
  }),200);
  assert.deepEqual(await keys('~','рижер'),[]);
  assert.deepEqual(await keys('~','ротации'),[description.key]);
  await response(await f.request(f.admin,'/issues/'+description.key,'DELETE'),204);
  assert.deepEqual(await keys('~','ротации'),[]);
});
