import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page, Project} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('project trash hides data from administrators and connected projects until restoration', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const peerProject = await f.project('DOCK');
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Перепроверить реестр перед перемещением'}),201);
  const peer = await response<Issue>(await f.request(f.admin,'/projects/'+peerProject.id+'/issues','POST',{title:'Сверить соседнюю накладную'}),201);
  const path = '/issues/'+issue.key;
  const peerLinks = '/issues/'+peer.key+'/links';
  const project = '/projects/'+f.main.id;
  await response(await f.request(f.admin,peerLinks,'POST',{type:'relates',targetKey:issue.key}),201);
  await response(await f.request(f.admin,path+'/comments','POST',{body:'Отметка перед удалением'}),201);
  await response(await f.request(f.admin,path+'/worklogs','POST',{seconds:'1h',startedAt:'2026-11-20T09:00:00Z'}),201);
  await response(await f.request(f.admin,project+'/trash','POST',{}),204);
  for (const endpoint of [path,project,project+'/boards','/projects/by-key/'+f.main.key])
    await rejected(await f.request(f.admin,endpoint),404,'NOT_FOUND');
  for (const q of ['project = SHIP','key = '+issue.key,'text ~ "Перепроверить реестр"']) {
    const result = await response<Page<{id:string}>>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q})),200);
    assert.deepEqual(result.items,[],q);
  }
  const picker = await response<Page<{id:string}>>(await f.request(f.admin,'/issues/search?q='+issue.key),200);
  assert.deepEqual(picker.items,[]);
  for (const endpoint of ['/projects','/projects/settings']) {
    const result = await response<Page<Project>>(await f.request(f.admin,endpoint),200);
    assert.ok(!result.items.some(item=>item.id===f.main.id));
  }
  const links = () => f.request(f.admin,peerLinks).then(r=>response<Page<{issue:{key:string}}>>(r,200));
  assert.deepEqual((await links()).items,[]);
  await rejected(await f.request(f.admin,peerLinks,'POST',{type:'blocks',targetKey:issue.key}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,'/projects','POST',{key:f.main.key,name:'Повтор ключа проекта'}),409,'CONFLICT');
  await response(await f.request(f.admin,project+'/trash','DELETE'),204);
  assert.deepEqual((await links()).items.map(link=>link.issue.key),[issue.key]);
  assert.equal((await response<Page<unknown>>(await f.request(f.admin,path+'/comments'),200)).items.length,1);
  assert.equal((await response<Page<unknown>>(await f.request(f.admin,path+'/worklogs'),200)).items.length,1);
});
