import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {issueFixture, response} from './issues-fixture';
import {addGroup, configure, crowd, deferred, pending, stored, until, type Fixture} from './approval-common';

function pauseRoster(f: Fixture) {
  const access = f.app.get(AccessService);
  const readers = access.readersOfIssues.bind(access);
  const resume = deferred();
  let backend: number | undefined;
  access.readersOfIssues = async (...args) => {
    if (!backend && args[2]==='workflow.approval.vote' && args[0].some(target => target.projectId===f.main.id)) {
      const connection = args[1]!;
      const {rows:[row]} = await connection.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
      backend = row!.pid;
      await resume.promise;
    }
    return readers(...args);
  };
  return {
    backend: () => backend,
    release() {
      resume.resolve();
      access.readersOfIssues = readers;
    },
  };
}

test('opening a 5000-person round lets directory edits and another project commit during roster calculation',
  {timeout: 180_000}, async t => {
    const f = await issueFixture(t);
    const {pool} = f.db;
    await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    const people = await crowd(f,5000,'Приёмщик','viewer');
    const group = await addGroup(f,'Приёмочная комиссия',people);
    const parent = await addGroup(f,'Бухгалтерия',[f.member.id]);
    const child = await addGroup(f,'Касса',[f.viewer.id]);
    const other = await f.project('OTH');
    const route = '/projects/'+f.main.id+'/custom-fields';
    const {id:field} = await response<{id:string}>(await f.request(f.admin,route,'POST',{name:'Комиссия',kind:'groups'}),201);
    const {review} = await configure(f,{approverIds:[],source:{kind:'field',fieldId:field}});
    const extensions = {customFields:{[field]:[group]}};
    const prepare = (title: string, statusId?: string) =>
      f.request(f.admin,f.list,'POST',{title,statusId}).then(result=>response<Issue>(result,201));
    const patch = (issue: Issue, fields: object) =>
      f.request(f.admin,'/issues/'+issue.key,'PATCH',fields).then(result=>response<Issue>(result,200));

    for (const [index,entry] of ['creation','transition','source edit'].entries()) await t.test(entry,async()=>{
      const existing = entry==='creation' ? undefined : await prepare('Приёмка накладных',entry==='source edit' ? review.id : undefined);
      if (entry==='source edit') {
        const round = (await pending(f,existing!.key))!;
        assert.equal(await until(async()=>!!(await pool.query('SELECT FROM workflow_approval_rounds WHERE id=$1 AND NOT roster_building',
          [round.id])).rowCount),true);
      }
      const gate = pauseRoster(f);
      const changing = existing ? patch(existing,{...(entry==='transition' && {statusId:review.id}),extensions}) :
        f.request(f.admin,f.list,'POST',{title:'Согласовать пять тысяч накладных',statusId:review.id,extensions})
          .then(result=>response<Issue>(result,201));
      try {
        assert.equal(await until(async()=>!!gate.backend(),20_000,20),true,'the real roster read reached the gate');
        const {rows:[locks]} = await pool.query<{holders:number;waiters:number}>(`
          SELECT count(*) FILTER (WHERE granted)::int AS holders,count(*) FILTER (WHERE NOT granted)::int AS waiters
          FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND pid=$1 AND locktype='advisory' AND classid=0 AND objid=740301 AND objsubid=1`,[gate.backend()]);
        assert.deepEqual(locks,{holders:0,waiters:0},'the stalled roster must hold no permission lock');
        const issue = await changing;
        const method = index%2 ? 'DELETE' : 'PUT';
        const groupPath = '/permissions/directory/groups/'+parent+'/members/'+f.viewer.id;
        const nest = await f.request(f.admin,`/directory-sync/groups/${parent}/children/${child}`,method);
        const member = await f.request(f.admin,groupPath,method);
        const elsewhere = await f.request(f.admin,`/projects/${other.id}/issues`,'POST',{title:'Счёт поставщику'});
        assert.deepEqual([nest.status,member.status,elsewhere.status],[204,204,201]);
        await patch(issue,{title:'Приёмка складских поставок, уточнение'});
      } finally {
        gate.release();
        await changing;
      }
      const round = (await pending(f,(await changing).key))!;
      assert.equal(await until(async()=>await stored(f,round.id)===5000,90_000),true);
    });
  });
