import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardOverview, Issue, Page, Sprint, SprintHistory} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {backfillFixture} from './backfill-fixture';
import {issueFixture, rejected, response} from './issues-fixture';

const actor = 'c812334f-040a-4e88-b396-acf5ac54ed85';
const project = '2e0925be-a0c2-46b1-8b97-e280ca278c84';
const sprint = '2c73f370-755e-4371-8da7-cd7db425e4df';
const target = '20000000-0000-0000-0000-000000000501';
const name = 'boards.sprint_history_project';
const token = tokenHash('sprint-legacy-session');

test('legacy sprint history stays visible through a resumed backfill and keeps new memberships', async t => {
  let board: string;
  const server = await backfillFixture(t, '2550', async pool => {
    await pool.query("INSERT INTO users(id,email,name) VALUES ($1,'sprint-admin@example.test','Вера Архипова')", [actor]);
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
      [actor,tokenHash(token)]);
    await pool.query("INSERT INTO projects(id,key,name,lead_id) VALUES ($1,'DOCK','Контейнерный терминал',$2)", [project,actor]);
    await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin') ON CONFLICT DO NOTHING", [project,actor]);
    const {rows: [row]} = await pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [project]);
    board = row!.id;
    await pool.query("INSERT INTO board_sprints(id,project_id,board_id,name) VALUES ($1,$2,$3,'Приёмка контейнеров')",
      [sprint,project,board]);
    await pool.query(
      `INSERT INTO issues(id,project_id,number,title,type_id,status_id,priority_id,author_id)
       SELECT ('20000000-0000-0000-0000-' || lpad(n::text,12,'0'))::uuid,$1,n,'Разгрузить партию № ' || n,t.id,s.id,p.id,$2
       FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
       CROSS JOIN issue_priorities p CROSS JOIN generate_series(1,501) n
       WHERE t.project_id=$1 AND t.is_default AND p.is_default`, [project,actor],
    );
    await pool.query(
      `INSERT INTO board_sprint_history(id,sprint_id,issue_id)
       SELECT ('30000000-0000-0000-0000-' || lpad(number::text,12,'0'))::uuid,$1,id
       FROM issues WHERE project_id=$2`, [sprint,project],
    );
  });
  const headers = {cookie: 'taskcup_session=' + token};
  const history = (params = '') => fetch(server.base + '/boards/' + board + '/sprint-history?issueId=' + target + params, {headers})
    .then(result => response<Page<SprintHistory>>(result, 200));
  const search = () => fetch(server.base + '/query/search?q=' + encodeURIComponent(
    'key = DOCK-501 AND sprint = "Приёмка контейнеров" ORDER BY sprint',
  ), {headers}).then(result => response<Page<{id: string}>>(result, 200));
  const before = await history();
  assert.deepEqual(before.items.map(row => row.sprintId), [sprint]);
  const searchBefore = await search();
  assert.deepEqual(searchBefore.items.map(row => row.id), [target]);
  assert.deepEqual(await server.progress(name), {last_id: null, completed: false});
  const firstWorker = server.worker();
  // The shared worker may have earlier jobs in this database as well.
  let progress = await server.progress(name);
  for (let i = 0; i < 100 && !progress?.last_id; i++) {
    await firstWorker.step();
    progress = await server.progress(name);
  }
  assert.deepEqual(progress, {last_id: '30000000-0000-0000-0000-000000000500', completed: false});
  assert.deepEqual(await history(), before);
  await server.db.pool.query(
    `INSERT INTO board_sprint_history(id,sprint_id,issue_id,left_at,end_points,exit_outcome,done_at_exit)
     VALUES ('10000000-0000-0000-0000-000000000001',$1,$2,clock_timestamp()+interval '1 second',3,'removed',false)`,
    [sprint,target],
  );
  const during = await history();
  assert.equal(during.items.length, 2);
  const page = await history('&limit=1');
  assert.ok(page.nextCursor);
  await firstWorker.onModuleDestroy();
  await server.fill(name, server.worker());
  assert.deepEqual(await server.progress(name), {last_id: '30000000-0000-0000-0000-000000000501', completed: true});
  assert.deepEqual(await history(), during);
  assert.deepEqual(await search(), searchBefore);
  const next = await history('&limit=1&cursor=' + encodeURIComponent(page.nextCursor));
  assert.deepEqual([...page.items, ...next.items], during.items);
  const {rows} = await server.db.pool.query(
    'SELECT DISTINCT project_id FROM board_sprint_history WHERE issue_id=$1', [target],
  );
  assert.deepEqual(rows, [{project_id: project}]);
});

test('upgrading a shared sprint projects open subtasks from their current issue project', async t => {
  const destination = '7dcb411b-21a4-4d4a-8d46-235cef000002';
  const parent = '006b069d-0576-4f4a-9db5-785feaff3b21';
  const job = 'boards.overview_subtask_project';
  let destinationBoard: string;
  const server = await backfillFixture(t, '4174', async pool => {
    await pool.query("INSERT INTO users(id,email,name) VALUES ($1,'dock-admin@example.test','Вера Архипова')", [actor]);
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
      [actor,tokenHash(token)]);
    await pool.query(
      "INSERT INTO projects(id,key,name,lead_id) VALUES ($1,'DOCK','Контейнерный терминал',$3),($2,'WARE','Склад назначения',$3)",
      [project,destination,actor],
    );
    await pool.query("INSERT INTO project_members VALUES ($1,$3,'admin'),($2,$3,'admin') ON CONFLICT DO NOTHING",
      [project,destination,actor]);
    const {rows: boards} = await pool.query<{id: string; project_id: string}>(
      "SELECT id,project_id FROM boards WHERE project_id=ANY($1::uuid[]) AND kind='scrum'", [[project,destination]],
    );
    destinationBoard = boards.find(board => board.project_id === destination)!.id;
    await pool.query(
      "INSERT INTO board_sprints(id,project_id,board_id,name,status,started_at) VALUES ($1,$2,$3,'Общая смена','active',now())",
      [sprint,project,boards.find(board => board.project_id === project)!.id],
    );
    await pool.query(
      `INSERT INTO issues(id,project_id,number,title,type_id,status_id,priority_id,author_id,board_sprint_id)
       SELECT $4,$1,1,'Принять рейс',t.id,s.id,p.id,$2,$3
       FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
       CROSS JOIN issue_priorities p WHERE t.project_id=$1 AND t.is_default AND p.is_default`,
      [destination,actor,sprint,parent],
    );
    await pool.query(
      `INSERT INTO issues(id,project_id,number,title,type_id,status_id,priority_id,author_id,parent_id)
       SELECT $4,$1,2,'Проверить пломбы',t.id,s.id,p.id,$2,$3
       FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
       CROSS JOIN issue_priorities p WHERE t.project_id=$1 AND t.subtask AND p.is_default`,
      [destination,actor,parent,target],
    );
    await pool.query('UPDATE board_sprint_history SET project_id=$2 WHERE issue_id=$1', [target,project]);
  });
  const overview = () => fetch(server.base + '/boards/' + destinationBoard + '/overview', {
    headers: {cookie: 'taskcup_session=' + token},
  }).then(result => response<BoardOverview>(result,200));
  assert.equal((await server.progress(job))?.completed,false);
  const before = await overview();
  assert.equal(before.columns.reduce((total, column) => total + column.count,0),2);
  await server.fill(job,server.worker());
  assert.deepEqual(await overview(),before);
  const {rows} = await server.db.pool.query(
    'SELECT project_id,overview_project_id FROM board_sprint_history WHERE issue_id=$1 AND left_at IS NULL', [target],
  );
  assert.deepEqual(rows,[{project_id: project,overview_project_id: destination}]);
});

test('a saved-filter board reads sprint history in a read-only snapshot with the active text index', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE query_index_language SET active='french',requested='french' WHERE singleton");
  const matching = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Les chevaux du dépôt',
  }), 201);
  const outsideFilter = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Inventaire des machines',
  }), 201);
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Écuries du dépôt', q: 'project = SHIP AND summary ~ "cheval"', share: {kind: 'all'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Inventaire des écuries', kind: 'scrum', filterId,
  }), 201);
  const path = '/boards/' + board.id;
  const added = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {
    name: 'Contrôle des équipements',
  }), 201);
  await response(await f.request(f.member, path + '/move', 'POST', {
    version: board.version, issueIds: [matching.id], sprintId: added.id,
  }), 200);
  const history = (issue: Issue) => path + '/sprint-history?issueId=' + issue.id;
  const result = await response<Page<SprintHistory>>(await f.request(f.viewer, history(matching)), 200);
  assert.deepEqual(result.items.map(({sprintId}) => sprintId), [added.id]);
  await rejected(await f.request(f.viewer, history(outsideFilter)), 404, 'NOT_FOUND');
});
