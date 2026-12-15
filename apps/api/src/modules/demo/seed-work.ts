import {randomUUID} from 'node:crypto';
import type {AppLocale} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {DemoCopy} from './seed-copy';
import type {DemoStory} from './seed-story';

export type SeedInput = {userId: string; projectId: string; locale: AppLocale; now: Date};
export type StatusIds = {todo: string; in_progress: string; review: string; done: string};
export type DemoSprint = {id: string; name: string; start: string; end: string; active: boolean};

type SeedIssue = {
  id: string;
  number: number;
  title: string;
  labels: string[];
  status_id: string;
  author_id: string;
  assignee_id: string | null;
  sprint_id: string | null;
  parent_id: string | null;
  story_points: number | null;
  created_at: string;
  updated_at: string;
  start_date: string | null;
  due_date: string | null;
  status_at: string | null;
  resolved_at: string | null;
  description: string;
  type: 'task' | 'story' | 'bug' | 'subtask';
  priority: number;
};

export type DemoWork = {
  active: SeedIssue[];
  backlog: SeedIssue[];
  subtasks: SeedIssue[];
  past: {issue: SeedIssue; sprint: DemoSprint}[];
};

// Use one calendar day for every date in this visit, including the sprint history.
export function demoDay(now: Date, offset: number) {
  const result = new Date(now);
  result.setUTCHours(0, 0, 0, 0);
  result.setUTCDate(result.getUTCDate() + offset);
  return result.toISOString();
}

export function demoTime(now: Date, offset: number, sequence: number) {
  const result = new Date(demoDay(now,offset));
  result.setUTCHours(10 + sequence % 6, 8 + sequence * 13 % 47);
  return result.toISOString();
}

function makeWork(
  now: Date, story: DemoStory, copy: DemoCopy, status: StatusIds, people: readonly [string, string, string, string],
  sprints: [DemoSprint, DemoSprint, DemoSprint],
): DemoWork {
  let number = 0;
  const [visitor, lead, developer, tester] = people;
  const entry = (title: string, created: number, patch: Partial<SeedIssue>): SeedIssue => {
    const sequence = ++number;
    const createdAt = demoTime(now,created,sequence);
    return {
      id: randomUUID(), number: sequence, title, labels: [], status_id: status.todo,
      author_id: people[1 + sequence % 3]!, assignee_id: null, sprint_id: null, parent_id: null, story_points: null,
      created_at: createdAt, updated_at: new Date(Date.parse(createdAt)+45*60_000).toISOString(),
      start_date: null, due_date: null, status_at: null, resolved_at: null,
      description: '', type: 'task', priority: 3, ...patch,
    };
  };
  const plan = [
    {status: status.todo, assignee: visitor, points: 5, due: 2, type: 'story'},
    {status: status.in_progress, assignee: lead, points: 3, due: 3, type: 'story'},
    {status: status.review, assignee: developer, points: 5, due: 1, type: 'bug'},
    {status: status.done, assignee: tester, points: 3, due: -1, type: 'task'},
    {status: status.todo, assignee: developer, points: 3, due: 1, type: 'bug'},
    {status: status.in_progress, assignee: developer, points: 8, due: 5, type: 'task'},
    {status: status.done, assignee: visitor, points: 2, due: 2, type: 'task'},
    {status: status.todo, assignee: lead, points: 2, due: 6, type: 'task'},
    {status: status.review, assignee: tester, points: 3, due: 2, type: 'bug'},
  ] as const;
  const active = story.rows.map(([title, labels], index) => {
    const card = plan[index]!;
    const updated = -1 - index % 3;
    const statusAt = demoTime(now,updated,index);
    return entry(title,-8 + index % 5,{
      labels, status_id: card.status, assignee_id: card.assignee, story_points: card.points, type: card.type,
      sprint_id: sprints[2].id, priority: index === 2 || index === 4 ? 2 : 3,
      start_date: demoDay(now,-4 + index % 4), due_date: demoDay(now,card.due),
      description: index === 0 ? copy.description : '',
      status_at: card.status===status.todo ? null : statusAt,
      updated_at: new Date(Date.parse(statusAt)+35*60_000).toISOString(),
      resolved_at: card.status===status.done ? statusAt : null,
    });
  });
  const backlog = story.later.map((title, index) => entry(title,-6 + index,{
    labels: story.rows[[0,1,3,6,7][index]!]![1], type: 'story',
  }));
  const main = active[0]!;
  const subtasks = copy.subtasks.map((title,index) => entry(title,-3 + index,{
    parent_id: main.id, labels: main.labels, type: 'subtask', assignee_id: index === 0 ? tester : visitor,
  }));
  const past = copy.shipped.map((title,index) => {
    const sprint = sprints[index < 3 ? 0 : 1];
    const start = index < 3 ? -32 : -18;
    const finished = demoTime(now,start + 3 + 3*(index%3),index);
    return {sprint, issue: entry(title,start,{
      author_id: index % 2 ? visitor : lead, assignee_id: index % 2 ? developer : tester,
      labels: story.rows[index]![1], status_id: status.done,
      story_points: [5,3,5,8,2,5][index]!, due_date: sprint.end,
      start_date: demoDay(now,start), status_at: finished,
      updated_at: new Date(Date.parse(finished)+35*60_000).toISOString(), resolved_at: finished,
    })};
  });
  return {active, backlog, subtasks, past};
}

export async function seedWork(
  client: PoolClient, {projectId, now}: SeedInput, story: DemoStory, copy: DemoCopy, statuses: StatusIds,
  people: readonly [string, string, string, string], sprints: [DemoSprint, DemoSprint, DemoSprint],
) {
  const work = makeWork(now, story, copy, statuses, people, sprints);
  const items = [...work.active, ...work.backlog, ...work.subtasks, ...work.past.map(({issue}) => issue)];
  await client.query(`WITH typed AS MATERIALIZED (
    SELECT id,CASE WHEN subtask THEN 'subtask' WHEN is_default THEN 'task'
      WHEN position=2 THEN 'story' WHEN position=4 THEN 'bug' END AS kind
    FROM issue_types WHERE project_id=$1 AND available
  ), created AS (
    INSERT INTO issues
      (id,project_id,number,type_id,status_id,priority_id,title,description,author_id,assignee_id,labels,start_date,due_date,
       parent_id,created_at,updated_at,resolved_at,workflow_resolution,story_points,board_sprint_id,
       query_status_entered_at,status_category_changed_at)
    SELECT i.id,$1,i.number,t.id,i.status_id,p.id,i.title,i.description,i.author_id,i.assignee_id,i.labels,i.start_date,i.due_date,
      i.parent_id,i.created_at,i.updated_at,i.resolved_at,CASE WHEN i.resolved_at IS NOT NULL THEN 'done' END,
      i.story_points,i.sprint_id,i.status_at,
      CASE WHEN i.status_id=$3 THEN i.status_at-interval '75 minutes' ELSE i.status_at END
    FROM jsonb_to_recordset($2::jsonb) AS i(
      id uuid,number integer,type text,status_id uuid,priority integer,title text,description text,author_id uuid,
      assignee_id uuid,labels text[],start_date date,due_date date,status_at timestamptz,parent_id uuid,created_at timestamptz,updated_at timestamptz,
      resolved_at timestamptz,story_points double precision,sprint_id uuid)
    JOIN typed t ON t.kind=i.type
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.position=i.priority
    ORDER BY i.number
    RETURNING number
  )
  UPDATE issue_counters SET last_number=(SELECT max(number) FROM created) WHERE project_id=$1`,
  [projectId, JSON.stringify(items), statuses.review]);
  return work;
}
