import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Plan, PlanSavedView, PlanScenario} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('scenario color inherits on copy, clears explicitly, and observes scenario revision and sharing', async t => {
  const f = await issueFixture(t);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Поставки по Волге',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id + '/scenarios';
  const base = await response<PlanScenario>(await f.request(f.admin,path + '/' + plan.defaultScenarioId),200);
  assert.equal(base.color,null);
  const scenario = await response<PlanScenario>(await f.request(f.admin,path,'POST',{
    name:'Задержка на разгрузке',color:'violet',
  }),201);
  assert.equal(scenario.color,'violet');
  const copy = async (name:string,color?:null) => response<PlanScenario>(await f.request(f.admin,path,'POST',{
    name,copyFrom:scenario.id,color,
  }),201);
  assert.equal((await copy('Резервный терминал')).color,'violet');
  assert.equal((await copy('Запасной причал',null)).color,null);
  const item = path + '/' + scenario.id;
  await rejected(await f.request(f.viewer,item,'PATCH',{version:scenario.version,color:'green'}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,item,'PATCH',{version:scenario.version,color:'url(https://example.test/a)'}),400,'INVALID_INPUT');
  const cleared = await response<PlanScenario>(await f.request(f.admin,item,'PATCH',{version:scenario.version,color:null}),200);
  assert.equal(cleared.color,null);
  assert.equal(cleared.name,scenario.name);
  await rejected(await f.request(f.admin,item,'PATCH',{version:scenario.version,color:'green'}),409,'CONFLICT');
  assert.equal((await response<PlanScenario>(await f.request(f.viewer,item),200)).color,null);
});

test('default saved view is scoped and versioned and resets after deletion or explicit clearing', async t => {
  const f = await issueFixture(t);
  const create = async (name:string, access:'private'|'authenticated') => response<Plan>(
    await f.request(f.admin,'/plans','POST',{name,access,sources:[{kind:'project',id:f.main.id}]}),201,
  );
  const plan = await create('Летняя навигация','authenticated');
  const other = await create('График швартовки','private');
  const path = '/plans/' + plan.id;
  const defaults = path + '/views/default';
  const createView = async (id:string,name:string) => response<PlanSavedView>(
    await f.request(f.admin,'/plans/' + id + '/views','POST',{
      name,settings:{kind:'list',groupBy:'team',colorBy:'priority',rollups:true,showCompleted:false},
    }),201,
  );
  const first = await createView(plan.id,'Причалы');
  const second = await createView(plan.id,'Буксиры');
  const foreign = await createView(other.id,'Другой план');
  const select = (viewId:string|null,version:number,actor=f.admin) =>
    f.request(actor,defaults,'PUT',{version,viewId});
  const planData = () => f.request(f.viewer,path).then(res => response<Plan>(res,200));
  const denied = async (id:string) => response(await select(id,plan.version),404);
  assert.equal(plan.defaultViewId,null);
  await rejected(await select(first.id,plan.version,f.viewer),403,'FORBIDDEN');
  assert.deepEqual(await denied(foreign.id),await denied(randomUUID()));
  await rejected(await select('посторонний идентификатор',plan.version),400,'INVALID_INPUT');
  const attempts = await Promise.all([select(first.id,plan.version),select(second.id,plan.version)]);
  assert.deepEqual(attempts.map(({status}) => status).sort(),[200,409]);
  const selected = await response<{version:number;defaultViewId:string}>(attempts.find(result => result.status === 200)!,200);
  assert.ok([first.id,second.id].includes(selected.defaultViewId));
  assert.equal((await planData()).defaultViewId,selected.defaultViewId);
  await rejected(await select(null,plan.version),409,'CONFLICT');

  const active = selected.defaultViewId === first.id ? first : second;
  await response(await f.request(f.admin,path + '/views/' + active.id + '?version=' + active.version,'DELETE'),204);
  const afterDelete = await planData();
  assert.equal(afterDelete.defaultViewId,null);
  assert.equal(afterDelete.version,selected.version+1);
  const remaining = active.id === first.id ? second : first;
  const replacement = await response<{version:number}>(await select(remaining.id,afterDelete.version),200);
  await response(await select(null,replacement.version),200);
  assert.equal((await planData()).defaultViewId,null);
});
