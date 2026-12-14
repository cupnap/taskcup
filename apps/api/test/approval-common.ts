import {randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import type {IssueOptions, WorkflowApprovalStep, WorkflowState} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';

export type Fixture = Awaited<ReturnType<typeof issueFixture>>;

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {resolve=done;});
  return {promise,resolve};
}

export function checker(name: string) {
  const failures: string[] = [];
  return {
    see(label: string, actual: unknown, expected: unknown) {
      const ok = JSON.stringify(actual) === JSON.stringify(expected);
      console.log(`${ok ? 'OK  ' : 'FAIL'} [${name}] ${label}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
      if (!ok) failures.push(label);
    },
    note(label: string, value: unknown) { console.log(`NOTE [${name}] ${label}: ${JSON.stringify(value)}`); },
    failures,
  };
}

export async function statuses(f: Fixture, projectId = f.main.id) {
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, '/projects/' + projectId + '/issue-options'), 200);
  return {
    review: statuses.find(status => status.category === 'in_progress')!,
    done: statuses.find(status => status.category === 'done')!,
    todo: statuses.find(status => status.category === 'todo')!,
  };
}

export async function configure(f: Fixture, step: Partial<WorkflowApprovalStep> = {}) {
  const route = '/projects/' + f.main.id + '/workflow';
  const {review, done, todo} = await statuses(f);
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  live.workflows[0]!.approvals = [{statusId: review.id, name: 'Согласование поставки', approverIds: [f.member.id, f.viewer.id],
    approvedStatusId: done.id, declinedStatusId: todo.id, ...step}];
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: saved.version}), 200);
  return {review, done, todo, route};
}

export async function addGroup(f: Fixture, name: string, people: string[]) {
  const {rows: [group]} = await f.db.pool.query<{id: string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id', [name]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) id', [group!.id, people]);
  return group!.id;
}

export async function crowd(f: Fixture, size: number, prefix: string, projectRole?: string) {
  const {rows} = await f.db.pool.query<{id: string}>(`INSERT INTO users(name,email)
    SELECT $2||' '||n,'demo-'||n||'-'||gen_random_uuid()||'@example.test' FROM generate_series(1,$1::int) n RETURNING id`, [size, prefix]);
  if (projectRole) await f.db.pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT $1,id,$3 FROM unnest($2::uuid[]) id`, [f.main.id, rows.map(row => row.id), projectRole]);
  return rows.map(row => row.id);
}

export async function signIn(f: Fixture, id: string): Promise<IssueTestUser> {
  const token = randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')", [id, tokenHash(token)]);
  return {id, cookie: 'taskcup_session=' + token};
}

export async function until(check: () => Promise<boolean>, ms = 20_000, step = 250) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return true; await delay(step); }
  return false;
}

export const transferBatch = (worker: object) => (worker as {transferBatch(): Promise<boolean>}).transferBatch();
export const stopWorker = (worker: object) => (worker as {onModuleDestroy(): Promise<void>}).onModuleDestroy();

export async function inbox(f: Fixture, actor: IssueTestUser) {
  const res = await f.request(actor, '/projects/' + f.main.id + '/approvals?view=mine');
  const body = await res.json() as {items?: {key: string}[]};
  return res.status === 200 ? body.items!.map(item => item.key).sort() : [String(res.status)];
}

export async function tql(f: Fixture, actor: IssueTestUser, q: string) {
  const res = await f.request(actor, '/query/search?' + new URLSearchParams({q, limit: '50'}));
  const body = await res.json() as {items?: {key: string}[]; error?: {code: string}};
  return res.status === 200 ? body.items!.map(item => item.key).sort() : [res.status + ' ' + body.error?.code];
}

export async function vote(f: Fixture, actor: IssueTestUser, key: string, id: string, decision = 'approve') {
  const res = await f.request(actor, '/issues/' + key + '/approvals/' + id + '/decision', 'POST', {decision});
  const body = await res.json() as {error?: {code: string}; state?: string};
  return {status: res.status, code: body.error?.code, state: body.state};
}

export async function pending(f: Fixture, key: string, actor = f.admin) {
  const {items} = await response<{items: {id: string; state: string; version: number; approvals: {id: string}[]}[]}>(
    await f.request(actor, '/issues/' + key + '/approvals'), 200);
  return items.find(item => item.state === 'pending');
}

// Copies of one API-created work item, without per-item API calls.
export async function copies(f: Fixture, sampleId: string, count: number, title: string) {
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT s.project_id,5000+n,s.type_id,s.status_id,s.priority_id,$3||' № '||n,s.author_id
    FROM issues s CROSS JOIN generate_series(1,$2::int) n WHERE s.id=$1`, [sampleId, count, title]);
  await f.db.pool.query(`UPDATE issue_counters SET last_number=greatest(last_number,5000+$2) WHERE project_id=$1`, [f.main.id, count]);
}

// The base has no roster fill worker: the probe runs on both trees.
export async function fillWorker(f: Fixture): Promise<object | undefined> {
  try {
    const path: string = '../src/modules/workflow/approval-roster-fill';
    const module = await import(path) as {ApprovalRosterFillWorker: new (...args: never[]) => object};
    return f.app.get(module.ApprovalRosterFillWorker);
  } catch { return undefined; }
}

export async function stored(f: Fixture, roundId: string) {
  return (await f.db.pool.query<{n: number}>(
    'SELECT count(*)::int AS n FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL', [roundId])).rows[0]!.n;
}

export async function pendingFills(f: Fixture) {
  const {rows: [exists]} = await f.db.pool.query<{ok: boolean}>("SELECT to_regclass('workflow_approval_roster_fills') IS NOT NULL AS ok");
  if (!exists!.ok) return 0;
  return (await f.db.pool.query<{n: number}>('SELECT count(*)::int AS n FROM workflow_approval_roster_fills')).rows[0]!.n;
}

export async function timed<T>(work: () => Promise<T>): Promise<[T, number]> {
  const started = Date.now();
  const value = await work();
  return [value, Date.now() - started];
}

// Holds a worker's cluster lock: its batches return without touching a job.
export async function pause(f: Fixture, lock: 'workflow.approval.roster.fill' | 'workflow.approval.reconciliation' | 'workflow.approval.publication' | 'workflow.shared.migrations') {
  // Not from the pool: closing the app must not wait for it.
  const client = new Client({connectionString: f.db.pool.options.connectionString ?? process.env.DATABASE_URL});
  await client.connect();
  client.on('error', () => undefined);
  let held = false;
  return {
    async hold() {
      if (held) return;
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [lock]);
      held = true;
    },
    async go() {
      if (!held) return;
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lock]);
      held = false;
    },
    async end() { await client.end().catch(() => undefined); },
  };
}

export async function reconciled(f: Fixture, ms = 60_000) {
  // Events delivered, then the job finished.
  const head = (await f.db.pool.query<{x: string}>('SELECT pg_current_xact_id()::text AS x')).rows[0]!.x;
  const delivered = await until(async () => !!(await f.db.pool.query(
    "SELECT 1 FROM outbox_consumers WHERE consumer='workflow.approval.reconciliation' AND writer_xid>=$1::xid8", [head])).rowCount, 4_000, 100);
  void delivered;
  return until(async () => !(await f.db.pool.query(
    "SELECT 1 FROM workflow_approval_reconciliations WHERE state<>'completed'")).rowCount, ms, 200);
}
