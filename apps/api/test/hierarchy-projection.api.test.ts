import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, IssueHierarchySettings, IssueOptions} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {issueFixture, response} from './issues-fixture';

test('project initialization during a hierarchy change inherits current levels and allows unrelated issue writes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const terminal = await f.project('TERM');
  const settings = '/admin/issue-hierarchy';
  const current = await response<IssueHierarchySettings>(await f.request(f.admin,settings),200);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const story = types.find(type => type.name === 'История')!;
  const levels = current.levels
    .map(level => ({...level,typeIds:level.typeIds.filter(id => id !== story.catalogueId)}))
    .concat({level:2,name:'Инициатива доставки',typeIds:[story.catalogueId!]});

  const held = await f.db.pool.connect();
  let configuration: Promise<Response>;
  let creation: Promise<Response>;
  let unrelated: Promise<Response> | undefined;
  let unrelatedFinishedFirst: boolean | undefined;
  try {
    await held.query('BEGIN');
    const {rows: [lock]} = await held.query<{pid:number}>(
      'SELECT pg_backend_pid() AS pid FROM issue_types WHERE id=$1 FOR UPDATE',[story.id],
    );
    const blockedBy = async (pid: number) => (await f.db.pool.query<{pid:number}>(
      'SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',[pid],
    )).rows[0];
    configuration = f.request(f.admin,settings,'PATCH',{version:current.version,levels});
    const waiting = await until(() => blockedBy(lock!.pid),'hierarchy did not reach the existing type projection');

    let responseReceived = false;
    creation = f.request(f.admin,'/projects','POST',{key:'FRGT',name:'Перевозки между терминалами'})
      .finally(() => { responseReceived = true; });
    const project = await until(async () => responseReceived ? null : await blockedBy(waiting.pid),
      'project creation did not reach the hierarchy projection');
    if (project) {
      let issueCreated = false;
      unrelated = f.request(f.admin,'/projects/' + terminal.id + '/issues','POST',{title:'Проверить работу терминала'})
        .finally(() => { issueCreated = true; });
      unrelatedFinishedFirst = await until(async () => {
        if (issueCreated) return true;
        if (await blockedBy(project.pid)) return false;
        return undefined;
      }, 'unrelated issue creation did not reach the permission lock');
    }
  } finally {
    await held.query('ROLLBACK');
    held.release();
  }

  const project = await response<{id:string}>(await creation,201);
  const updated = await response<IssueHierarchySettings>(await configuration,200);
  assert.equal(updated.version,current.version + 1);
  const remotePath = '/projects/' + project.id;
  const options = await response<IssueOptions>(await f.request(f.admin,remotePath + '/issue-options'),200);
  const initiative = options.types.find(type => type.catalogueId === story.catalogueId)!;
  assert.equal(initiative.hierarchyLevel,2);
  assert.ok(unrelated);
  await response(await unrelated,201);
  assert.equal(unrelatedFinishedFirst,true,'creation in an existing project must finish before the new project can initialize');
  const parent = await response<Issue>(await f.request(f.admin,remotePath + '/issues','POST',{
    title:'Распределить рейсы по терминалам',typeId:initiative.id,
  }),201);
  const epic = options.types.find(type => type.epic)!;
  const child = await response<Issue>(await f.request(f.admin,remotePath + '/issues','POST',{
    title:'Объединить рейсы к станции',typeId:epic.id,parentId:parent.id,
  }),201);
  assert.equal(child.parentId,parent.id);
});
