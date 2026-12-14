import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueHierarchySettings, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type SearchResult = {count: number; items: {key: string}[]; nextCursor: string | null};

test('TQL descendants traverse cross-project hierarchy and stop at each hidden ancestor', async t => {
  const f = await issueFixture(t);
  const restricted = await f.project('CARGO');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[restricted.id,f.viewer.id]);
  const settingsUrl = '/admin/issue-hierarchy';
  const settings = await response<IssueHierarchySettings>(await f.request(f.admin,settingsUrl),200);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const initiativeType = types.find(type => type.name === 'История')!;
  const levels = settings.levels.map(level => ({
    ...level,typeIds:level.typeIds.filter(id => id !== initiativeType.catalogueId),
  }));
  levels.push({level:2,name:'Программа',typeIds:[initiativeType.catalogueId!]});
  await response(await f.request(f.admin,settingsUrl,'PATCH',{version:settings.version,levels}),200);

  const create = async (projectId: string, title: string, typeId: string, parentId?: string) => response<Issue>(
    await f.request(f.admin,'/projects/' + projectId + '/issues','POST',{title,typeId,parentId}),201,
  );
  const initiative = await create(f.main.id,'Пересмотр поставок',initiativeType.id);
  const localEpicType = types.find(type => type.epic)!;
  const localWorkType = types.find(type => type.isDefault)!;
  const localSubtask = types.find(type => type.subtask)!;
  const {types: remoteTypes} = await response<IssueOptions>(
    await f.request(f.admin,'/projects/' + restricted.id + '/issue-options'),200,
  );
  const visible = await create(f.main.id,'Поставка в открытый регион',localEpicType.id,initiative.id);
  const secret = await create(restricted.id,'Контракт с закрытым складом',remoteTypes.find(type => type.epic)!.id,initiative.id);
  const behindSecret = await create(f.main.id,'Сверить открытые накладные',localWorkType.id,secret.id);
  const story = await create(f.main.id,'Утвердить график перевозок',localWorkType.id,visible.id);
  const subtask = await create(f.main.id,'Позвонить диспетчеру',localSubtask.id,story.id);

  const search = (q: string, who = f.viewer, page: Record<string,string> = {}) =>
    f.request(who,'/query/search?' + new URLSearchParams({q,...page}));
  const keys = async (q: string, who = f.viewer) =>
    (await response<SearchResult>(await search(q,who),200)).items.map(({key}) => key).sort();
  const descendants = (root: string) => 'descendantsOf(' + JSON.stringify(root) + ')';
  const query = 'issue IN ' + descendants(initiative.key);
  const all = [visible,secret,behindSecret,story,subtask].map(({key}) => key).sort();
  assert.deepEqual(await keys(query),all);

  const level = await response<{id: string}>(await f.request(f.admin,'/projects/' + restricted.id + '/permission-levels',
    'POST',{name:'Договоры поставщиков',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/' + secret.key + '/security','PUT',{levelId:level.id}),204);
  for (const key of [secret.key,'CARGO-987654321'])
    await rejected(await f.request(f.viewer,'/issues/' + key),404,'NOT_FOUND');
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/' + behindSecret.key),200)).key,behindSecret.key);
  const expected = [visible,story,subtask].map(({key}) => key).sort();
  assert.deepEqual(await keys(query),expected);
  assert.deepEqual(await keys(query,f.admin),all);
  assert.deepEqual(await keys('key IN portfolioChildIssuesOf(' + initiative.key + ')'),expected);
  assert.deepEqual(await keys('key IN portfolioChildworkitemsOf(' + initiative.key.toLowerCase() + ')'),expected);
  assert.deepEqual(await keys('key = ' + descendants(initiative.key)),expected);
  assert.deepEqual(await keys('project = SHIP AND issue NOT IN ' + descendants(initiative.key)),
    [initiative.key,behindSecret.key].sort());
  for (const key of [secret.key,'CARGO-987654321'])
    assert.deepEqual(await keys('issue IN ' + descendants(key)),[]);

  const ordered = query + ' ORDER BY key';
  const first = await response<SearchResult>(await search(ordered,f.viewer,{limit:'2'}),200);
  assert.equal(first.count,3);
  assert.deepEqual(first.items.map(({key}) => key),expected.slice(0,2));
  assert.ok(first.nextCursor);
  const second = await response<SearchResult>(await search(ordered,f.viewer,{limit:'2',cursor:first.nextCursor}),200);
  assert.deepEqual(second.items.map(({key}) => key),expected.slice(2));
  assert.equal(second.count,3);
  assert.deepEqual(await response(await f.request(f.viewer,'/query/count?' + new URLSearchParams({q:query})),200),{count:3});
  const suggestions = (prefix: string) => f.request(f.viewer,'/query/suggestions?' +
    new URLSearchParams({field:'parent',prefix}));
  assert.deepEqual((await response<{values:string[]}>(await suggestions('CARGO'),200)).values,[]);
  assert.deepEqual((await response<{values:string[]}>(await suggestions(story.key),200)).values,[story.key]);
  const metadata = await response<{fields:{name:string;completionFunctions?:{template:string}[]}[]}>(await f.request(
    f.viewer,'/query/suggestions',
  ),200);
  for (const field of ['issue','key'])
    assert.equal(metadata.fields.find(({name}) => name === field)?.completionFunctions?.[0]?.template,
      'descendantsOf("")');

  for (const q of [
    'issue IN descendantsOf()',
    'issue IN descendantsOf(SHIP-1,CARGO-1)',
    'issue IN descendantsOf("не ключ")',
    'issue IN descendantsOf("SHIP-9999999999")',
    'issue > ' + descendants(initiative.key),
  ]) await rejected(await search(q),400,'TQL_INVALID');
});
