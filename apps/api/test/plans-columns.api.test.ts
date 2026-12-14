import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('target dates are projected as civil date strings in search results and CSV for visible work', async t => {
  const f = await issueFixture(t);
  const create = (title:string,targetDates?:{start:string;end:string}) =>
    f.request(f.admin,f.list,'POST',{title,...(targetDates && {extensions:{targetDates}})})
      .then(res => response<Issue>(res,201));
  const dated = await create('Проверить крепления контейнера длинной серии перед ночной погрузкой',{
    start:'2028-02-25',end:'2028-02-29',
  });
  const empty = await create('Подготовить новое расписание');
  const query = new URLSearchParams({
    q:'project = SHIP ORDER BY targetStart ASC',columns:'key,targetStart,targetEnd',
  });
  type Row = {values:{key:string;targetStart:string|null;targetEnd:string|null}};
  const results = await response<Page<Row>>(await f.request(f.viewer,'/query/search?' + query),200);
  assert.deepEqual(results.items.map(({values}) => values),[
    {key:dated.key,targetStart:'2028-02-25',targetEnd:'2028-02-29'},
    {key:empty.key,targetStart:null,targetEnd:null},
  ]);
  const exported = await f.request(f.viewer,'/query/export?' + query);
  assert.equal(exported.status,200);
  const civilDate = new Intl.DateTimeFormat('ru',{dateStyle:'medium',timeZone:'UTC'});
  assert.equal(await exported.text(),[
    'Ключ задачи,Плановое начало,Плановое окончание',
    [dated.key,civilDate.format(new Date('2028-02-25')),civilDate.format(new Date('2028-02-29'))].join(','),
    empty.key + ',,',
    '',
  ].join('\r\n'));
  const anonymousScope = new URLSearchParams({columns:'key,targetStart,targetEnd'});
  const hidden = await response<Page<Row>>(await f.request(f.outsider,'/query/search?' + anonymousScope),200);
  assert.deepEqual(hidden.items,[]);
  await rejected(await f.request(f.viewer,'/query/search?columns=targetStart,targetStart'),400,'INVALID_INPUT');
});
