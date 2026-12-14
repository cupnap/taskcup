import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Page, Plan, PlanDraftCreateResult, PlanScenario, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';

const counts = ({total,scheduled,sprintDateConflicts}:PlanWorkSummary) => ({total,scheduled,sprintDateConflicts});

test('Plans summary of a large plan reads cross-project, own and draft sprints with dense, sparse and no links', async t => {
  const f = await issueFixture(t);
  const big = await seedPerfIssues(f.db.pool,'BIGP',4_500,{analyze:false});
  const dock = await f.project('DOCK');
  await f.db.pool.query(
    `INSERT INTO project_members(project_id,user_id,role) SELECT p,$3::uuid,'member' FROM unnest($1::uuid[]) p
     UNION ALL SELECT p,$2::uuid,'admin' FROM unnest($1::uuid[]) p ON CONFLICT DO NOTHING`,[[big.id,dock.id],f.admin.id,f.member.id]);
  await f.db.pool.query(
    'UPDATE issues SET start_date=NULL,due_date=NULL,target_start=NULL,target_end=NULL WHERE project_id=$1 AND number<=40',[big.id]);
  const board = async (projectId:string,name:string) =>
    response<Board>(await f.request(f.admin,'/projects/' + projectId + '/boards','POST',{name,kind:'scrum'}),201);
  const [dockBoard,bigBoard] = [await board(dock.id,'Причальные спринты'),await board(big.id,'Спринты склада')];
  const sprint = async (target:Board,name:string,start:string,end:string) => (await f.db.pool.query<{id:string}>(
    `INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date)
     SELECT project_id,id,$2,'planned',$3,$4 FROM boards WHERE id=$1 RETURNING id`,
    [target.id,name,start,end])).rows[0]!.id;
  const dockSprint = await sprint(dockBoard,'Общая погрузка','2020-03-01','2020-03-14');
  const ownSprint = await sprint(bigBoard,'Инвентаризация','2020-04-01','2020-04-14');
  const patchSprint = await sprint(bigBoard,'Перенос из черновика','2020-05-01','2020-05-14');
  const createSprint = await sprint(bigBoard,'Новые задачи сценария','2020-06-01','2020-06-14');
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Склад и причал',sources:[{kind:'project',id:big.id}],shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const summary = async (target:Plan) =>
    counts(await response<PlanWorkSummary>(await f.request(f.member,'/plans/' + target.id + '/summary'),200));
  const before = await summary(plan);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE project_id=$1 AND number BETWEEN 1 AND 10',[big.id,dockSprint]);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE project_id=$1 AND number BETWEEN 11 AND 20',[big.id,ownSprint]);
  await f.db.pool.query(
    "UPDATE issues SET target_start='2020-02-25' WHERE project_id=$1 AND number IN (1,11)",[big.id]);
  const live = {...before,scheduled:before.scheduled + 20,sprintDateConflicts:before.sprintDateConflicts + 2};
  assert.deepEqual(await summary(plan),live,'both visible sprints contribute their dated issues');
  const drafts = '/plans/' + plan.id + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const {items} = await response<Page<PlanWorkItem>>(await f.request(f.member,'/plans/' + plan.id + '/items?sort=key&limit=50'),200);
  const undated = items.find(({key}) => key === 'BIGP-21')!;
  assert.equal(undated.start,null);
  const staged = await response<PlanScenario>(await f.request(f.member,drafts,'POST',{
    version:1,edits:[{issueId:undated.id,revision:undated.revision,patch:{sprintId:patchSprint}}],
  }),201);
  await response<PlanDraftCreateResult>(await f.request(f.member,drafts + '/create','POST',{
    version:staged.version,projectId:big.id,issue:{title:'Подготовить стеллажи к приёмке'},sprintId:createSprint,
  }),201);
  const drafted = {...live,total:live.total + 1,scheduled:live.scheduled + 2};
  const links = [
    ['no links',''],
    ['sparse links',"INSERT INTO issue_links(source_id,target_id,kind) SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1 WHERE a.project_id=$1 AND a.number%45=0"],
    ['dense links',"INSERT INTO issue_links(source_id,target_id,kind) SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+2 WHERE a.project_id=$1"],
  ] as const;
  for (const [mode,sql] of links) {
    if (sql) await f.db.pool.query(sql,[big.id]);
    assert.deepEqual(await summary(plan),drafted,mode + ': plan summary with drafts');
  }
});
