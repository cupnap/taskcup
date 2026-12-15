import {randomUUID} from 'node:crypto';
import {defaultProjectName, type AppLocale, type DashboardWidget, type WorkflowScheme} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {recordImportedIssueHistory} from '../issues';
import {restoreIssueVersionsFrom} from '../releases';
import {demoCopy, type DemoCopy} from './seed-copy';
import {demoStory, type DemoStory} from './seed-story';
import {demoDay, demoTime, seedWork, type DemoSprint, type DemoWork, type SeedInput, type StatusIds} from './seed-work';

type BoardConfiguration = {boardId: string; statuses: StatusIds; workflowId: string};

export function demoIdentity(locale: AppLocale) {
  const {me, project} = demoStory[locale];
  return {name: me, project};
}

export async function seedDemo(client: PoolClient, input: SeedInput) {
  const story = demoStory[input.locale];
  const copy = demoCopy[input.locale];
  const people = [input.userId, ...await seedPeople(client, input, story)] as const;
  const config = await seedBoard(client, input, story, copy);
  const sprints = await seedSprints(client, input, config.boardId, story, copy);
  const work = await seedWork(client, input, story, copy, config.statuses, people, sprints);
  await seedReferences(client, input, config, work, story, copy, people);
  await seedReleases(client, input, sprints, work, people);
  await seedHistory(client, config.statuses, work, people);
  await seedDashboard(client, input, config.boardId, sprints[2], copy);
  return {boardId: config.boardId};
}

async function seedPeople(client: PoolClient, {projectId, userId, locale}: SeedInput, {people}: DemoStory) {
  const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
  await client.query(`WITH characters AS (
    INSERT INTO users (id,email,name,language)
    SELECT id,id::text || '@demo.invalid',name,$4 FROM unnest($1::uuid[],$2::text[]) AS person(id,name)
    RETURNING id
  ), recorded AS (
    INSERT INTO demo_people (visit_id,user_id) SELECT $3,id FROM characters
  )
  INSERT INTO project_members (project_id,user_id,role) SELECT $5,id,'member' FROM characters`,
  [ids, [people.maria, people.oleg, people.vera], userId, locale, projectId]);
  return ids;
}

async function seedBoard(
  client: PoolClient, {projectId, userId, locale}: SeedInput, story: DemoStory, copy: DemoCopy,
): Promise<BoardConfiguration> {
  const {rows: [board]} = await client.query<{id: string}>(`
    UPDATE boards SET name=$2,stock_name=false WHERE project_id=$1 RETURNING id`, [projectId, story.board]);
  if (!board) throw new Error('Demo project has no default Scrum board');
  const review = {id: randomUUID(), name: story.review, category: 'in_progress', color: '#7c3aed'} as const;
  const {rows: [stored]} = await client.query<{live: WorkflowScheme}>(`
    SELECT live FROM workflow_schemes WHERE project_id=$1`, [projectId]);
  const stock = stored?.live.statuses;
  const todo = stock?.find(status => status.category === 'todo');
  const working = stock?.find(status => status.category === 'in_progress');
  const done = stock?.find(status => status.category === 'done');
  const workflowId = stored?.live.workflows[0]?.id;
  if (!todo || !working || !done || !workflowId) throw new Error('Demo project has no default workflow');
  const statuses = [todo, working, review, done];
  const live: WorkflowScheme = {
    statuses,
    workflows: [{
      id: workflowId, name: defaultProjectName('workflow', locale), typeIds: [],
      initialStatusId: todo.id, statusIds: statuses.map(status => status.id),
      transitions: [
        {from: todo.id, to: working.id, name: story.start},
        {from: working.id, to: review.id, name: story.send},
        {from: review.id, to: done.id, name: story.approve, resolution: 'default'},
        {from: review.id, to: working.id, name: story.back},
        {from: done.id, to: working.id, name: story.back},
      ],
      approvals: [{statusId: review.id, name: copy.approval, approverIds: [userId], requiredApprovals: 1,
        approvedStatusId: done.id, declinedStatusId: working.id}],
    }],
  };
  await client.query(`WITH ordered AS (
    UPDATE issue_statuses SET position=4 WHERE project_id=$1 AND id=$5
  ), review AS (
    INSERT INTO issue_statuses (id,project_id,name,category,position,color)
    VALUES ($2,$1,$3,'in_progress',3,$4)
    RETURNING id
  )
  UPDATE workflow_schemes SET live=$6 WHERE project_id=$1`,
  [projectId, review.id, review.name, review.color, done.id, JSON.stringify(live)]);

  await client.query(`UPDATE board_columns SET position=3 WHERE board_id=$1 AND position=2`, [board.id]);
  await client.query(`WITH review_column AS (
    INSERT INTO board_columns (board_id,name,position) VALUES ($2,$3,2) RETURNING id
  )
  INSERT INTO board_column_statuses (project_id,board_id,column_id,status_id)
  SELECT $1,$2,id,$4 FROM review_column`, [projectId, board.id, review.name, review.id]);
  return {boardId: board.id, workflowId, statuses: {todo: todo.id, in_progress: working.id, review: review.id, done: done.id}};
}

async function seedSprints(
  client: PoolClient, {projectId, now}: SeedInput, boardId: string, story: DemoStory, copy: DemoCopy,
): Promise<[DemoSprint, DemoSprint, DemoSprint]> {
  const [first, second] = copy.pastSprints;
  const sprint = (name: string, start: number, end: number, active = false): DemoSprint =>
    ({id: randomUUID(), name, start: demoDay(now,start), end: demoDay(now,end), active});
  const sprints: [DemoSprint, DemoSprint, DemoSprint] = [
    sprint(first,-32,-19), sprint(second,-18,-5), sprint(story.sprint,-4,9,true),
  ];
  await client.query(`INSERT INTO board_sprints
    (id,project_id,board_id,name,goal,status,start_date,end_date,started_at,completed_at,created_at)
    SELECT x.id,$1,$2,x.name,CASE WHEN x.active THEN $4 ELSE '' END,
      CASE WHEN x.active THEN 'active' ELSE 'completed' END,x.start::date,x.end_at::date,
      x.start,CASE WHEN x.active THEN NULL ELSE end_at END,x.start-interval '2 days'
    FROM jsonb_to_recordset($3::jsonb) AS x(id uuid,name text,active boolean,start timestamptz,end_at timestamptz)`,
  [projectId, boardId, JSON.stringify(sprints.map(({end, ...sprint}) => ({...sprint, end_at: end}))), copy.goal]);
  return sprints;
}

async function seedReferences(
  client: PoolClient, input: SeedInput, config: BoardConfiguration, work: DemoWork,
  story: DemoStory, copy: DemoCopy, people: readonly [string, string, string, string],
) {
  const {active, backlog} = work;
  const issue = active[0]!;
  await client.query(`WITH notes AS (
    INSERT INTO issue_comments (issue_id,author_id,body,created_at)
    SELECT $1,p.author,p.body,$4::timestamptz+p.sequence*interval '95 minutes'
    FROM unnest($2::uuid[],$3::text[]) WITH ORDINALITY AS p(author,body,sequence)
  ), links AS (
    INSERT INTO issue_links (source_id,target_id,kind)
    VALUES (least($1::uuid,$5::uuid),greatest($1::uuid,$5::uuid),'relates'),($1::uuid,$6::uuid,'blocks')
  ), component AS (
    INSERT INTO project_components (project_id,name,lead_id) VALUES ($7,$8,$9) RETURNING id
  )
  INSERT INTO issue_components (project_id,issue_id,component_id)
  SELECT $7,x.id,component.id FROM unnest($10::uuid[]) AS x(id) CROSS JOIN component`,
  [issue.id, [people[2],people[3],people[1]], copy.comments, demoTime(input.now,-2,0),
    active[2]!.id, backlog[0]!.id, input.projectId, story.services, people[2], [active[5]!.id, active[6]!.id]]);

  await client.query(`WITH rounds AS (
    INSERT INTO workflow_approval_rounds
      (project_id,issue_id,workflow_id,status_id,approved_status_id,declined_status_id,name,requested_at,required_approvals)
    SELECT $1, i.id,$2,$3,$4,$5,$6,$7,1 FROM unnest($8::uuid[]) AS i(id)
    RETURNING id,issue_id
  ), voters AS (
    INSERT INTO workflow_approval_people (round_id,user_id) SELECT id,$9 FROM rounds
  )
  INSERT INTO workflow_approval_search (project_id,issue_id,round_id,state,approver_ids,approver_name)
  SELECT $1,issue_id,id,'pending',ARRAY[$9::uuid],$10 FROM rounds`,
  [input.projectId, config.workflowId, config.statuses.review, config.statuses.done, config.statuses.in_progress,
    copy.approval, demoDay(input.now,-1), active.filter(issue => issue.status_id === config.statuses.review).map(issue => issue.id),
    input.userId, story.me]);
}

async function seedReleases(client: PoolClient, {projectId}: SeedInput, sprints: DemoSprint[], work: DemoWork,
  people: readonly [string, string, string, string]) {
  const versions = sprints.slice(1).map((sprint,index) => ({
    id: randomUUID(), name: index===0 ? '1.3.0' : '1.4.0', description:sprint.name,
    start:sprint.start, end:sprint.end, released:!sprint.active, position:index+1,
  }));
  const assignments = [
    ...work.past.slice(-3).map(({issue}) => ({issue:issue.id,version:versions[0]!.id})),
    ...work.active.map(issue => ({issue:issue.id,version:versions[1]!.id})),
  ];
  await client.query(`WITH versions AS (
    INSERT INTO release_versions (id,project_id,name,description,start_date,release_date,released,position)
    SELECT v.id,$1,v.name,v.description,v.start,v.finish,v.released,v.position
    FROM jsonb_to_recordset($2::jsonb) AS v(id uuid,name text,description text,start date,finish date,released boolean,position int)
    RETURNING id
  )
  INSERT INTO release_approvers (version_id,user_id,state)
  SELECT id,a.person,a.state FROM versions CROSS JOIN (VALUES ($4::uuid,'approved'),($5::uuid,'waiting')) a(person,state)
  WHERE id=$3`, [projectId, JSON.stringify(versions.map(({end,...version}) => ({...version,finish:end}))),
    versions[1]!.id, people[2], people[3]]);
  await restoreIssueVersionsFrom({client,publish: () => undefined}, `
    SELECT $1,a.issue,'fixVersions',a.version
    FROM jsonb_to_recordset($2::jsonb) AS a(issue uuid,version uuid)`, [projectId,JSON.stringify(assignments)]);
}

async function seedHistory(client: PoolClient, statuses: StatusIds, {active, subtasks, past}: DemoWork,
  people: readonly [string, string, string, string]) {
  const current = [...active, ...subtasks];
  await client.query(`UPDATE board_sprint_history h SET entered_at=x.entered
    FROM unnest($1::uuid[],$2::timestamptz[]) AS x(id,entered)
    WHERE h.issue_id=x.id AND h.left_at IS NULL`,
  [current.map(issue => issue.id), current.map(issue => issue.created_at)]);
  await client.query(`INSERT INTO board_sprint_history
    (sprint_id,issue_id,entered_at,left_at,start_points,end_points,exit_outcome,done_at_exit)
    SELECT x.sprint,x.issue,x.entered,x.left_at,x.points,x.points,'done_at_completion',true
    FROM jsonb_to_recordset($1::jsonb) AS x(sprint uuid,issue uuid,entered timestamptz,left_at timestamptz,points double precision)`,
  [JSON.stringify(past.map(({issue, sprint}) =>
    ({sprint: sprint.id, issue: issue.id, entered: sprint.start, left_at: sprint.end, points: issue.story_points})))]);

  const changed = [...current, ...past.map(({issue}) => issue)].map(issue => ({
    ...issue, reviewer:people[1 + issue.number % 3], teammate:people[1 + (issue.number+1) % 3],
  }));
  await recordImportedIssueHistory({client, publish: () => undefined}, `
    WITH items AS (
      SELECT * FROM jsonb_to_recordset($5::jsonb) AS x(id uuid,created_at timestamptz,status_id uuid,
        status_at timestamptz,author_id uuid,assignee_id uuid,reviewer uuid,teammate uuid)
    )
    SELECT id,teammate,'assigneeId','null'::jsonb,to_jsonb(assignee_id),created_at+interval '20 minutes',NULL
    FROM items WHERE assignee_id IS NOT NULL
    UNION ALL
    SELECT id,author_id,'statusId',to_jsonb($1::uuid),to_jsonb($2::uuid),
      CASE status_id WHEN $2 THEN status_at ELSE status_at-interval '75 minutes' END,NULL
    FROM items WHERE status_at IS NOT NULL
    UNION ALL
    SELECT id,teammate,'statusId',to_jsonb($2::uuid),to_jsonb($3::uuid),
      CASE status_id WHEN $4 THEN status_at-interval '30 minutes' ELSE status_at END,NULL
    FROM items WHERE status_id IN ($3,$4)
    UNION ALL
    SELECT id,reviewer,'statusId',to_jsonb($3::uuid),to_jsonb($4::uuid),status_at,NULL
    FROM items WHERE status_id=$4`, [statuses.todo,statuses.in_progress,statuses.review,statuses.done,JSON.stringify(changed)]);
}

async function seedDashboard(client: PoolClient, {projectId, userId}: SeedInput, boardId: string, sprint: DemoSprint, copy: DemoCopy) {
  const source = {kind: 'tql', q: 'project = "' + projectId + '"'} as const;
  const widgets: DashboardWidget[] = [
    {id: randomUUID(), column: 0, kind: 'sprintHealth', boardId, sprintId: sprint.id},
    {id: randomUUID(), column: 0, kind: 'assigned', source, pageSize: 10},
    {id: randomUUID(), column: 1, kind: 'distribution', source, field: 'status', chart: 'bar'},
    {id: randomUUID(), column: 1, kind: 'sprintBurndown', boardId, sprintId: sprint.id},
  ];
  await client.query(`WITH dashboard AS (
    INSERT INTO dashboards (owner_id,name,columns,widgets) VALUES ($1,$2,2,$3) RETURNING id
  ) INSERT INTO dashboard_defaults (user_id,dashboard_id) SELECT $1,id FROM dashboard`,
  [userId, copy.dashboard, JSON.stringify(widgets)]);
}
