import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

type Issue = {id: string; key: string};
type Link = {id: string; url: string; title: string; kind: string; display: string; version: number};
type Remote = {id: string; globalId?: string | null; object: {url: string; title: string; summary?: string | null}};

test('remote links and smart links are one collection with one count and one global id search', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Согласовать макет склада'}), 201);
  const other = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Соседняя задача без ссылок'}), 201);
  const root = '/issues/' + issue.key;
  const wiki = 'https://wiki.example.test/pages/viewpage.action?pageId=42';
  const remote = await response<Remote>(await f.request(f.member, root + '/remote-links', 'POST', {
    globalId: 'confluence::42', object: {url: wiki, title: 'Confluence: регламент приёмки', summary: 'Раздел 4. Ночные рейсы'},
  }), 201);
  const external = await response<{items: Link[]}>(await f.request(f.viewer, root + '/external-links'), 200);
  assert.deepEqual(external.items.map(({id, url, title, kind}) => ({id, url, title, kind})),
    [{id: remote.id, url: wiki, title: 'Confluence: регламент приёмки', kind: 'link'}]);

  const figma = 'https://www.figma.com/design/Ab12Cd34Ef/Warehouse?node-id=1-2';
  const design = await response<Link>(await f.request(f.member, root + '/external-links', 'POST', {
    title: 'Макет склада', url: figma, kind: 'design', display: 'card',
  }), 201);
  const remotes = await response<{items: Remote[]}>(await f.request(f.viewer, root + '/remote-links'), 200);
  assert.deepEqual(remotes.items.map(({id, object: {url, title}}) => ({id, url, title})),
    [{id: remote.id, url: wiki, title: 'Confluence: регламент приёмки'}, {id: design.id, url: figma, title: 'Макет склада'}]);

  const search = async (q: string) => (await response<{items: {key: string}[]}>(await f.request(f.viewer,
    '/query/search?' + new URLSearchParams({q: 'project = SHIP AND ' + q})), 200)).items.map(item => item.key);
  assert.deepEqual(await search('externalLinkCount = 2'), [issue.key]);
  assert.deepEqual(await search('externalLinkCount = 0'), [other.key]);
  assert.deepEqual(await search('design[totalCount] = 1'), [issue.key]);
  assert.deepEqual(await search(`issue in issuesWithRemoteLinksByGlobalId("${figma}")`), [issue.key]);
  assert.deepEqual(await search('issue in issuesWithRemoteLinksByGlobalId("confluence::42")'), [issue.key]);

  await response(await f.request(f.member, root + '/external-links/' + remote.id, 'PUT', {
    title: 'Confluence: регламент приёмки, ред. 2', url: wiki, kind: 'page', display: 'url', version: 1,
  }), 200);
  const renamed = await response<Remote>(await f.request(f.viewer, root + '/remote-links/' + remote.id), 200);
  assert.equal(renamed.object.title, 'Confluence: регламент приёмки, ред. 2');
  assert.equal(renamed.globalId, 'confluence::42');
  assert.equal(renamed.object.summary, 'Раздел 4. Ночные рейсы');
  assert.deepEqual(await search('linkedPageCount = 1'), [issue.key]);
  await response(await f.request(f.member, root + '/remote-links/' + design.id, 'DELETE'), 204);
  assert.deepEqual((await response<{items: Link[]}>(await f.request(f.viewer, root + '/external-links'), 200)).items.map(link => link.id),
    [remote.id]);
  assert.deepEqual(await search('externalLinkCount = 1 AND design[totalCount] = 0'), [issue.key]);
  await response(await f.request(f.member, root + '/external-links/' + remote.id + '?version=1', 'DELETE'), 409);
  const legacy = root + '/remote-links/' + remote.id;
  const legacyInput = {globalId: renamed.globalId, object: {...renamed.object, title: 'Регламент приёмки, ред. 3'}};
  await response(await f.request(f.member, legacy + '?version=1', 'PUT', legacyInput), 409);
  await response(await f.request(f.viewer, legacy + '?version=2', 'PUT', legacyInput), 403);
  await response(await f.request(f.member, legacy + '?version=bad', 'PUT', legacyInput), 400);
  await response(await f.request(f.member, legacy + '?version=2', 'PUT', legacyInput), 204);
  await response(await f.request(f.member, legacy + '?version=2', 'DELETE'), 409);
  await response(await f.request(f.member, legacy + '?version=3', 'DELETE'), 204);
});

test('issue history names the added, renamed and removed link with a translatable action', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить схему проезда'}), 201);
  const root = '/issues/' + issue.key + '/external-links';
  const link = await response<Link>(await f.request(f.member, root, 'POST', {
    title: 'Схема проезда к складу «Север»', url: 'https://maps.example.test/north', kind: 'link', display: 'url',
  }), 201);
  await response(await f.request(f.member, root + '/' + link.id, 'PUT', {
    title: 'Схема проезда, зимний вариант', url: 'https://maps.example.test/north', kind: 'link', display: 'url', version: 1,
  }), 200);
  await response(await f.request(f.member, root + '/' + link.id + '?version=2', 'DELETE'), 204);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  const rows = history.items.filter(row => row.field === 'externalLink').map(({before, after}) => ({before, after}));
  assert.deepEqual(rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [
    {before: null, after: {operation: 'created', title: 'Схема проезда к складу «Север»'}},
    {before: null, after: {operation: 'deleted', title: 'Схема проезда, зимний вариант'}},
    {before: {operation: 'updated', title: 'Схема проезда к складу «Север»'}, after: {operation: 'updated', title: 'Схема проезда, зимний вариант'}},
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
});

test('issue links and project pages list in the order they were added across pages', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Документы рейса'}), 201);
  const titles = ['Накладная', 'Путевой лист', 'Акт приёмки', 'Фото пломбы', 'Маршрут', 'Договор перевозки', 'Счёт-фактура'];
  const issueRoot = '/issues/' + issue.key + '/external-links';
  const pagesRoot = '/projects/' + f.main.id + '/pages';
  for (const [n, title] of titles.entries()) {
    await response(await f.request(f.member, issueRoot, 'POST', {title, url: 'https://docs.example.test/trip/' + n, display: 'url'}), 201);
    await response(await f.request(f.admin, pagesRoot, 'POST', {title, url: 'https://wiki.example.test/space/' + n, kind: 'page', display: 'url'}), 201);
  }
  for (const root of [issueRoot, pagesRoot]) {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = '?limit=3' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const result: {items: Link[]; nextCursor: string | null} = await response(await f.request(f.viewer, root + query), 200);
      seen.push(...result.items.map(link => link.title));
      cursor = result.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, titles, root);
  }
});
