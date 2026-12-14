import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, Plan, PlanDependency, PlanPlanning, PlanSource} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

const source = (id:string):PlanSource => ({kind:'project',id});

for (const restoreBeforePatch of [false,true]) test(
  'resubmitting the opened source list preserves the unreadable source ' + (restoreBeforePatch ? 'after access returns' : 'while access is revoked'),
  async t => {
    const f = await issueFixture(t);
    const vault = await f.project('VAULT');
    const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
    const revoke = () => f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
    await grant();
    const full = [source(f.main.id),source(vault.id)];
    const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
      access:'authenticated',name:'Погрузка и закрытый склад',sources:full,
    }),201);
    const path = '/plans/' + plan.id;
    const get = async () => response<Plan>(await f.request(f.member,path),200);
    await revoke();
    const opened = await get();
    assert.deepEqual(opened.sources,full.slice(0,1));
    assert.equal(opened.sourcesIncomplete,true);
    if (restoreBeforePatch) {
      await grant();
      const restored = await get();
      assert.deepEqual(restored.sources,full);
      assert.equal(restored.version,opened.version);
    }
    const patched = await response<Plan>(await f.request(f.member,path,'PATCH',{
      version:opened.version,name:'Приёмка на причале',sources:opened.sources,
    }),200);
    if (!restoreBeforePatch) await grant();
    const final = await get();
    t.diagnostic(JSON.stringify({restoreBeforePatch,opened:opened.sources.length,patched:patched.sources.length,
      restored:final.sources.length,expected:full.length}));
    assert.equal(final.name,'Приёмка на причале');
    assert.deepEqual(final.sources,full);
  },
);

test('release without visible versions has the same reader projection as a release with no version link',async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const {rows:[version]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO release_versions(project_id,name,position) VALUES($1,'Закрытая версия склада',1) RETURNING id",[vault.id]);
  const release = {id:randomUUID(),name:'Декабрьский выпуск',start:null,end:null,versionIds:[],issueIds:[]};
  const projection = async (versionIds:string[]) => {
    const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      access:'authenticated',name:'Поставка на причал',sources:[source(f.main.id),source(vault.id)],
    }),201);
    const path = '/plans/' + plan.id + '/planning';
    const saved = await response<PlanPlanning>(await f.request(f.admin,path,'PUT',{
      version:plan.version,releases:[{...release,versionIds}],teams:[],iterations:[],allocations:[],
    }),200);
    assert.deepEqual(saved.releases[0]?.versionIds,versionIds);
    return response<PlanPlanning>(await f.request(f.outsider,path),200);
  };
  const before = await projection([]);
  const after = await projection([version!.id]);
  t.diagnostic(JSON.stringify({withoutLink:before.releases.length,withHiddenLink:after.releases.length,visibleVersions:after.versions?.length}));
  assert.deepEqual(before.releases,[release]);
  assert.deepEqual(after,before);
});

test('an all-hidden source list and candidate IDs preserve the plan and return 4xx consistently',async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    access:'authenticated',name:'Закрытый причал',sources:[source(vault.id)],
  }),201);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const path = '/plans/' + plan.id;
  const opened = await response<Plan>(await f.request(f.member,path),200);
  assert.deepEqual(opened.sources,[]);
  const update = (sources:PlanSource[]) => f.request(f.member,path,'PATCH',{version:opened.version,sources});
  const empty = await update(opened.sources);
  const hidden = await update([source(vault.id)]);
  const missing = await update([source(randomUUID())]);
  t.diagnostic(JSON.stringify({empty:empty.status,hidden:hidden.status,missing:missing.status}));
  assert.ok(empty.status >= 400 && empty.status < 500);
  assert.equal(hidden.status,404);
  assert.equal(missing.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  const renamed = await response<Plan>(await f.request(f.member,path,'PATCH',{
    version:opened.version,name:'Закрытый причал, смена № 2',
  }),200);
  assert.deepEqual(renamed.sources,[]);
  await grant();
  const restored = await response<Plan>(await f.request(f.member,path),200);
  assert.deepEqual(restored.sources,plan.sources);
  assert.equal(restored.version,opened.version+1);
});

test('the same accepted source reordering has the same projection with and without a hidden source',async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const dock = await f.project('DOCK');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$3,'admin'),($2,$3,'admin')",[vault.id,dock.id,f.member.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[dock.id,f.viewer.id]);
  const visible = [source(f.main.id),source(dock.id)];
  const paths:string[] = [];
  for (const sources of [visible,[...visible,source(vault.id)]]) {
    const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
      access:'authenticated',name:'Погрузка и приёмка',sources,
    }),201);
    paths.push('/plans/' + plan.id);
  }
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const next = [...visible].reverse();
  const updates:PlanSource[][] = [];
  for (const path of paths) {
    const shared = await response<Plan>(await f.request(f.viewer,path),200);
    assert.deepEqual(shared.sources,visible);
    assert.equal(shared.sourcesIncomplete,undefined);
    const opened = await response<Plan>(await f.request(f.member,path),200);
    assert.deepEqual(opened.sources,visible);
    const updated = await response<Plan>(await f.request(f.member,path,'PATCH',{version:opened.version,sources:next}),200);
    updates.push(updated.sources);
  }
  t.diagnostic(JSON.stringify(updates.map(sources => sources.map(({id}) => id === f.main.id ? 'main' : 'dock'))));
  assert.deepEqual(updates,[next,next]);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const restored = await response<Plan>(await f.request(f.member,paths[1]!),200);
  assert.deepEqual(restored.sources,[...next,source(vault.id)]);
});

test('only an explicitly removed readable source disappears from a plan',async t => {
  const f = await issueFixture(t);
  const dock = await f.project('DOCK');
  const vault = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$3,'admin'),($2,$3,'admin')",[vault.id,dock.id,f.member.id]);
  const main = source(f.main.id);
  const removable = source(dock.id);
  const protectedSource = source(vault.id);
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Погрузка и приёмка',sources:[main,removable,protectedSource],
  }),201);
  const path = '/plans/' + plan.id;
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const opened = await response<Plan>(await f.request(f.member,path),200);
  assert.deepEqual(opened.sources,[main,removable]);
  const patch = (removedSources:PlanSource[]) => f.request(f.member,path,'PATCH',{
    version:opened.version,sources:[main],removedSources,
  });
  const hidden = await patch([protectedSource]);
  const missing = await patch([source(randomUUID())]);
  assert.equal(hidden.status,404);
  assert.equal(missing.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  assert.equal((await patch([main])).status,400);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const result = await response<Plan>(await patch([removable]),200);
  assert.deepEqual(result.sources,[main,protectedSource]);
});

test('returned project, board and filter sources retain their cross-project dependency after a form save',async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Приёмка закрытых поставок',q:'project = VAULT',share:{kind:'all'},
  }),201);
  const board = await response<{id:string}>(await f.request(f.admin,'/projects/' + vault.id + '/boards','POST',{
    name:'Погрузка на складе',kind:'scrum',filterId:filter.id,
  }),201);
  const from = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Опломбировать контейнер'}),201);
  const to = await response<Issue>(await f.request(f.admin,'/projects/' + vault.id + '/issues','POST',{
    title:'Принять контейнер по ведомости',
  }),201);
  const link = await response<{id:string}>(await f.request(f.admin,'/issues/' + from.key + '/links','POST',{
    type:'blocks',targetKey:to.key,
  }),201);
  const full = [source(f.main.id),source(vault.id),{kind:'board',id:board.id},{kind:'filter',id:filter.id}];
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{name:'График поставки',sources:full}),201);
  const path = '/plans/' + plan.id;
  const get = async () => response<Plan>(await f.request(f.member,path),200);
  const dependencies = async () => (await response<Page<PlanDependency>>(
    await f.request(f.member,path + '/dependencies'),200)).items;
  const initial = await dependencies();
  assert.deepEqual(initial.map(({id,fromId,toId}) => [id,fromId,toId]),[[link.id,from.id,to.id]]);
  const share = (kind:'private'|'all') => f.request(f.admin,'/query/filters/' + filter.id,'PATCH',{share:{kind}});
  await response(await share('private'),200);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const opened = await get();
  assert.deepEqual(opened.sources,full.slice(0,1));
  assert.deepEqual(await dependencies(),[]);
  await grant();
  await response(await share('all'),200);
  const saved = await response<Plan>(await f.request(f.member,path,'PATCH',{
    version:opened.version,name:'График поставки № 2',sources:opened.sources,
  }),200);
  assert.deepEqual(saved.sources,full);
  assert.deepEqual(await dependencies(),initial);
});
