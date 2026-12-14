import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, GroupByReport, Issue, Page, ReportGroupIssue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('reports intersect the board and published saved-filter project scopes as sharing changes', async t => {
  const f = await issueFixture(t);
  const rail = await f.project('RAIL');
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [rail.id,f.viewer.id]);
  const label = 'накладные';
  const createIssue = async (projectId: string, title: string) => response<Issue>(
    await f.request(f.admin, '/projects/' + projectId + '/issues', 'POST', {title, labels:[label]}), 201,
  );
  const local = await createIssue(f.main.id,'Сверить открытую накладную поставщика');
  const remote = await createIssue(rail.id,'Уточнить накладную закрытого маршрута');
  const boardFilter = await response<{id: string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Маршруты двух складов', q:'project IN (SHIP, RAIL)', share:{kind:'all'},
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/'+f.main.id+'/boards','POST',{
    name:'Сводка отгрузок',kind:'kanban',filterId:boardFilter.id,
  }),201);
  const published = await response<{id: string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Накладные опубликованного склада',q:'',share:{kind:'public',id:f.main.id},
  }),201);

  const path = '/boards/'+board.id+'/reports';
  const query = '?kind=groupBy&field=labels&filterId=';
  const groups = async (filterId: string) =>
    (await response<GroupByReport>(await f.request(f.viewer,path+query+filterId),200)).groups.map(group => ({
      value:group.value, total:group.total, ids:group.issues.map(issue => issue.id).sort(),
    }));
  assert.deepEqual(await groups(boardFilter.id),[{value:label,total:2,ids:[local.id,remote.id].sort()}]);
  assert.deepEqual(await groups(published.id),[{value:label,total:1,ids:[local.id]}]);
  const {items} = await response<Page<ReportGroupIssue>>(await f.request(f.viewer,
    path+'/group-issues?field=labels&value='+encodeURIComponent(label)+'&filterId='+published.id,
  ),200);
  assert.deepEqual(items.map(issue => issue.id),[local.id]);

  const filterPath = '/query/filters/'+published.id;
  await response(await f.request(f.admin,filterPath,'PATCH',{q:'labels = "возвраты"'}),200);
  assert.deepEqual(await groups(published.id),[]);
  await response(await f.request(f.admin,filterPath,'PATCH',{q:'labels = "'+label+'"'}),200);
  assert.deepEqual(await groups(published.id),[{value:label,total:1,ids:[local.id]}]);

  await response(await f.request(f.admin,'/query/filters/'+boardFilter.id,'PATCH',{
    share:{kind:'public',id:rail.id},
  }),200);
  assert.deepEqual(await groups(published.id),[]);
  await response(await f.request(f.admin,filterPath,'PATCH',{share:{kind:'all'}}),200);
  assert.deepEqual(await groups(published.id),[{value:label,total:1,ids:[remote.id]}]);
  await response(await f.request(f.admin,filterPath,'PATCH',{share:{kind:'private'}}),200);
  const nonexistent = await response(await f.request(f.viewer,path+query+randomUUID()),404);
  assert.deepEqual(await response(await f.request(f.viewer,path+query+published.id),404),nonexistent);
  await rejected(await f.request(f.viewer,path+query+'мусор'),400,'INVALID_INPUT');
});

test('grouping issues by one field reports progress and supports drill-downs for release and catalogue fields', async t => {
  const f = await issueFixture(t);
  const {rows:[board]} = await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  const {rows:[project]} = await f.db.pool.query<{name:string}>('SELECT name FROM projects WHERE id=$1',[f.main.id]);
  const {rows:[reporter]} = await f.db.pool.query<{name:string}>('SELECT name FROM users WHERE id=$1',[f.admin.id]);
  const {rows:[resolution]} = await f.db.pool.query<{id:string;name:string}>(
    "SELECT id,name FROM issue_resolutions WHERE legacy_key='done'",
  );
  const catalogue = async (path: string, name: string) => response<{id:string;name:string}>(
    await f.request(f.admin,'/projects/'+f.main.id+'/'+path,'POST',{name}),201,
  );
  const fix = await catalogue('versions','Мартовский выпуск');
  const extraFix = await catalogue('versions','Срочное исправление');
  const affected = await catalogue('versions','Февральский выпуск');
  const component = await catalogue('components','Терминалы склада');
  const privateComponent = await catalogue('components','Закрытая система');
  const create = async (title: string, extensions?: Record<string,string[]>) => response<Issue>(
    await f.request(f.admin,f.list,'POST',{title,extensions}),201,
  );
  const visible = await create('Сверить остатки',{
    fixVersions:[fix.id,extraFix.id],affectedVersions:[affected.id],components:[component.id],
  });
  const empty = await create('Проверить черновик накладной');
  const hidden = await create('Сверить закрытый склад',{
    fixVersions:[fix.id],affectedVersions:[affected.id],components:[privateComponent.id],
  });
  await f.db.pool.query('UPDATE issues SET resolution_id=$2,resolved_at=now() WHERE id=$1',[visible.id,resolution!.id]);
  await f.db.pool.query(`WITH restricted AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,'Закрытая поставка',ARRAY['role:admin']) RETURNING id
  ) UPDATE issues SET security_level_id=restricted.id FROM restricted WHERE issues.id=$2`,[f.main.id,hidden.id]);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query('UPDATE issues SET author_id=(SELECT id FROM users WHERE anonymous_author) WHERE id=$1',[empty.id]);
  const path = '/boards/'+board!.id+'/reports';
  const groups = async (field: string) =>
    (await response<GroupByReport>(await f.request(f.viewer,path+'?kind=groupBy&field='+field),200)).groups;

  const cases = [
    ['fixVersions',fix.name,[visible.id]], ['affectedVersions',affected.name,[visible.id]],
    ['component',component.name,[visible.id]], ['resolution',resolution!.name,[visible.id]],
    ['reporter',reporter!.name,[visible.id]], ['project',project!.name,[visible.id,empty.id]],
  ] as const;
  for (const [field,label,ids] of cases) await t.test('group and expand '+field,async () => {
    const report = await groups(field);
    const group = report.find(item => item.value === label);
    assert.ok(group);
    assert.equal(group.total,ids.length);
    assert.equal(group.completed,1);
    assert.deepEqual(group.issues.map(issue => issue.id).sort(),[...ids].sort());
    assert.ok(report.every(item => item.issues.every(issue => issue.id !== hidden.id)));
    const {items} = await response<Page<ReportGroupIssue>>(await f.request(f.viewer,
      path+'/group-issues?'+new URLSearchParams({field,value:label})),200);
    assert.deepEqual(items.map(issue => issue.id).sort(),[...ids].sort());
    if (field !== 'project') {
      assert.deepEqual(report.find(item => item.value === null)?.issues.map(issue => issue.id),[empty.id]);
      const blank = await response<Page<ReportGroupIssue>>(await f.request(f.viewer,path+'/group-issues?'+new URLSearchParams({field})),200);
      assert.deepEqual(blank.items.map(issue => issue.id),[empty.id]);
    }
    if (field === 'fixVersions') assert.deepEqual(report.find(item => item.value === extraFix.name)?.issues.map(issue => issue.id),[visible.id]);
  });

  await t.test('hide component values when the project grant changes',async () => {
    await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='components.view'");
    const report = await groups('component');
    assert.deepEqual(report.map(({value,total}) => ({value,total})),[{value:null,total:2}]);
    const {items} = await response<Page<ReportGroupIssue>>(await f.request(f.viewer,
      path+'/group-issues?'+new URLSearchParams({field:'component',value:component.name})),200);
    assert.deepEqual(items,[]);
  });
  await rejected(await f.request(f.outsider,path+'?kind=groupBy&field=fixVersions'),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,path+'?kind=groupBy&field=unknown'),400,'INVALID_INPUT');
});
