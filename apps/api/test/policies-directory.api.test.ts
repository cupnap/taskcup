import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Page,DirectoryEntry} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('policy pickers find named projects and groups outside the first page and resolve only visible selected items',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const project=await f.project('SOUTH');
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Ревизоры склада') RETURNING id");
  const root='/admin/policies/directory/';
  const page=async(kind:string,query:Record<string,string>)=>response<Page<DirectoryEntry>>(
    await f.request(f.admin,root+kind+'?'+new URLSearchParams(query)),200);
  assert.deepEqual((await page('projects',{q:'south'})).items,[{id:project.id,key:'SOUTH',name:'Платформа доставки SOUTH'}]);
  const first=await page('projects',{limit:'1'});
  assert.ok(first.nextCursor);
  const second=await page('projects',{limit:'1',cursor:first.nextCursor});
  assert.notEqual(first.items[0]!.id,second.items[0]!.id);
  assert.equal((await page('projects',{ids:[project.id,randomUUID()].join(',')})).items.length,1);
  assert.deepEqual((await page('groups',{q:'ВИЗОРЫ'})).items,[{id:group!.id,name:'Ревизоры склада'}]);
  assert.equal((await f.request(f.viewer,root+'projects')).status,403);
  assert.equal((await f.request(f.admin,root+'projects?ids=bad')).status,400);
  assert.equal((await f.request(f.admin,root+'bad')).status,400);
  await f.db.pool.query("UPDATE permission_rules SET principals='{}' WHERE action='project.settings.view'");
  assert.deepEqual((await page('projects',{ids:project.id})).items,(await page('projects',{ids:randomUUID()})).items);
});
