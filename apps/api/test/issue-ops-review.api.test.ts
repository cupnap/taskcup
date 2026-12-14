import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {RequestMethod} from '@nestjs/common';
import {METHOD_METADATA, PATH_METADATA} from '@nestjs/common/constants';
import {DiscoveryService, MetadataScanner} from '@nestjs/core';
import {visitorActions, type Issue, type IssueOptions} from '@taskcup/shared';
import {routeAccess} from '../src/core/routes';
import {apiRootServerKey} from '../src/core/api-schema';
import {tokenHash} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

const headers = {origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};

test('anonymous writes require admission and bulk creation requires an account', async t => {
  const f = await issueFixture(t);
  const bulk = '/projects/' + f.main.id + '/issue-ops/bulk-create';
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка накладных'}),201);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'anyone')
    WHERE action IN ('project.view','issue.view','issue.create','issue.comment')`);
  const post = (path: string, body: unknown) =>
    fetch(f.base+path,{method:'POST',headers,body:JSON.stringify(body)});
  const titles = Array.from({length:50},(_,i) => 'Заявка на доставку ' + (i+1));
  const writes = new Map([
    [f.list,{title:'Одиночная заявка'}],
    ['/issues/'+issue.key+'/comments',{body:'Остался один документ'}],
  ]);
  const challenges = new Set([...writes.keys()].map(path => path+'/captcha'));
  const scanner = new MetadataScanner();
  const paths = (target: Function): string[] => [Reflect.getMetadata(PATH_METADATA,target) ?? ''].flat();
  let visited = 0;
  for (const {instance,metatype} of f.app.get(DiscoveryService).getControllers()) {
    if (!instance || !metatype) continue;
    const proto = Object.getPrototypeOf(instance);
    for (const name of scanner.getAllMethodNames(proto)) {
      const handler = proto[name];
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA,handler) as RequestMethod];
      const access = routeAccess(handler,metatype);
      if (!method || ['GET','HEAD','OPTIONS'].includes(method) || !access || !('action' in access)
        || !visitorActions.includes(access.action)) continue;
      for (const prefix of paths(metatype)) for (const suffix of paths(handler)) {
        const path = ('/'+prefix+'/'+suffix).replace(/\/{2,}/g,'/').replace(/\/$/,'')
          .replace(':projectId',f.main.id).replace(':issueKey',issue.key);
        const body = writes.get(path);
        if (body) await rejected(await post(path,body),400,'CAPTCHA_REQUIRED');
        else if (challenges.has(path)) assert.equal((await post(path,{})).status,201,path);
        else {
          const base = Reflect.getMetadata(apiRootServerKey,metatype) ? f.base.replace(/\/api$/,'') : f.base;
          const result = await fetch(base+path,{
            method,headers,body:JSON.stringify(path===bulk ? {titles} : {}),
          });
          assert.ok([401,403].includes(result.status),method+' '+path+' responded '+result.status);
        }
        visited++;
      }
    }
  }
  assert.ok(visited >= 5);
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  const created = await response<{items:Issue[]}>(await f.request(f.member,bulk,'POST',{titles}),201);
  assert.equal(created.items.length,50);
  await rejected(await f.request(f.member,bulk,'POST',{titles:[null]}),400,'INVALID_INPUT');
  for (const scope of ['read','write']) {
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    await f.db.pool.query("INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",
      [f.member.id,tokenHash(secret),'Интеграция поставок',[scope]]);
    const result = await fetch(f.base+bulk,{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+secret},
      body:JSON.stringify({titles:['Заявка через интеграцию']}),
    });
    if (scope === 'read') await rejected(result,403,'FORBIDDEN');
    else assert.equal((await response<{items:Issue[]}>(result,201)).items[0]?.title,'Заявка через интеграцию');
  }
});

test('moving a parent skips trashed children and restore reattaches only a compatible parent', async t => {
  const f = await issueFixture(t);
  const destination = await f.project('DEPOT');
  const src = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const dst = await response<IssueOptions>(await f.request(f.admin,`/projects/${destination.id}/issue-options`),200);
  const parent = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Родитель с удалённой подзадачей'}),201);
  const makeChild = (title: string) => f.request(f.member,f.list,'POST',{
    title,typeId:src.types.find(x=>x.subtask)!.id,parentId:parent.id,
  }).then(r => response<Issue>(r,201));
  const child = await makeChild('Ошибочная подзадача');
  const separate = await makeChild('Дубликат подзадачи');
  for (const task of [child,separate]) await response(await f.request(f.admin,'/issues/'+task.key,'DELETE'),204);
  await rejected(await f.request(f.outsider,'/issues/'+child.key+'/restore-trash','POST'),404,'NOT_FOUND');
  await response(await f.request(f.admin,'/issues/'+child.key+'/restore-trash','POST'),204);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+child.key),200)).parentId,parent.id);
  await response(await f.request(f.admin,'/issues/'+child.key,'DELETE'),204);
  await response<Issue>(await f.request(f.admin,'/issues/'+parent.key+'/move','POST',{
    projectId:destination.id,typeId:dst.types.find(x=>x.isDefault)!.id,
  }),200);
  await response(await f.request(f.admin,'/issues/'+child.key+'/restore-trash','POST'),204);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+child.key),200)).parentId,null);
  const current = await response<Issue>(await f.request(f.admin,'/issues/'+parent.key),200);
  await response(await f.request(f.admin,'/issues/'+current.key+'/move','POST',{
    projectId:f.main.id,typeId:src.types.find(x=>x.isDefault)!.id,
  }),200);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'role:member')
    WHERE action='issue.delete'`);
  await response(await f.request(f.member,'/issues/'+separate.key+'/restore-trash','POST'),204);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+separate.key),200)).parentId,parent.id);
});

test('TQL resolves previous keys with current issue visibility', async t => {
  const f = await issueFixture(t);
  const destination = await f.project('DEPOT');
  const dst = await response<IssueOptions>(await f.request(f.admin,`/projects/${destination.id}/issue-options`),200);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Перенос со старым ключом'}),201);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/'+issue.key+'/move','POST',{
    projectId:destination.id,typeId:dst.types.find(x=>x.isDefault)!.id,
  }),200);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200)).key,moved.key);
  const search = async (actor: typeof f.admin, q: string) => {
    const page = await response<{items:{key:string}[]}>(await f.request(actor,'/query/search?q='+encodeURIComponent(q)),200);
    return page.items.map(row=>row.key);
  };
  for (const q of [`key = ${issue.key}`,`issue in (${issue.key})`,`key = ${moved.key}`]) {
    assert.deepEqual(await search(f.admin,q),[moved.key],q);
    assert.deepEqual(await search(f.member,q),[],q);
  }
  assert.ok(!(await search(f.admin,`key != ${issue.key}`)).includes(moved.key));
});

test('archived cards remain readable and reject writes', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Архивная задача'}),201);
  const path = '/issues/'+issue.key;
  await response(await f.request(f.admin,path+'/archive','POST'),204);
  assert.ok((await response<Issue>(await f.request(f.member,path),200)).archivedAt);
  await response(await f.request(f.member,path+'/comments'),200);
  await response(await f.request(f.member,path+'/history'),200);
  await rejected(await f.request(f.member,path+'/comments','POST',{body:'Комментарий в архив'}),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path,'PATCH',{title:'Правка архива'}),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path+'/clone','POST',{}),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path+'/split','POST',{title:'Часть',description:''}),404,'NOT_FOUND');
});
