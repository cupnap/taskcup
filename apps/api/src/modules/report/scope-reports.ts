import type { Actor, BoardCalendar, BoardEstimation, ReportQuery, ReportUnit, ScopeReport } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, type AccessService } from '../../core';
import { boardEstimateSql, type BoardConfig } from '../boards';
import { isBoardDone, readReportColumns, type Column } from './board-columns';
import { estimateHistoryPredicate, historicalEstimate, reportEstimation } from './estimation';
import type { IssueChange } from './history';
import { baseReportRows, type ReportRows } from './scope';
import { reportProjectPredicate } from './sprints';
import { workingDates } from './working-days';

export type ScopeReportQuery = Extract<ReportQuery, {kind: ScopeReport['kind']}>;
type Board = Awaited<ReturnType<BoardConfig['readable']>>;
type MemberField = 'parentId' | 'fixVersions';
type Field = MemberField | 'estimate' | 'statusId';
type Change = {at: number; field: Field; old: unknown; new: unknown};
type Candidate = {
  copies: number; created: number; resolved: number | null;
  status: string; points: number | null; member: boolean; changes: Change[];
};
type StoredChange = Omit<IssueChange, 'at'> & {at: string};
type CandidateData = [copies: number, created: number, resolved: number | null,
  status: string, estimate: number | null, member: boolean, changes: StoredChange[] | null];
type Target = {
  id: string; name: string; projectId: string; projectKey: string;
  plannedStart: string | null; plannedEnd: string | null; start: number | null; released: boolean;
};
type Sprint = {id: string; name: string; start: number; end: number; active: boolean};
type Point = ScopeReport['points'][number];
type Delta = {at: number; scope: number; done: number; credit: number; velocity: number};
type State = {member: boolean; points: number | null; column?: Column};
type Bind = Parameters<ReportRows>[0];

const issueLimit = 500;
const pointLimit = 1200;
const day = 86_400_000;
const epoch = (field: string) => `floor(extract(epoch FROM ${field})*1000)::float8`;

function isEpic(query: ScopeReportQuery): query is Extract<ScopeReportQuery, {kind: 'epicReport' | 'epicBurndown'}> {
  return query.kind === 'epicReport' || query.kind === 'epicBurndown';
}
const missing = (epic: boolean) => new ApiError(404, 'NOT_FOUND', epic ? 'Epic not found' : 'Version not found');

async function readTarget(client: PoolClient, actor: Actor, access: AccessService, board: Board, zone: string,
  query: ScopeReportQuery, rows: ReportRows,
) {
  const values: unknown[] = [];
  const bind: Bind = value => '$' + values.push(value);
  const projectId = board.filterId ? null : board.projectId;
  const epic = isEpic(query);
  const id = bind(epic ? query.epicId : query.versionId);
  const source = epic
    ? `SELECT i.id,coalesce(nullif(i.epic_name,''),i.title) AS name,i.project_id,
              NULL::text AS "plannedStart",NULL::text AS "plannedEnd",NULL::float8 AS start,false AS released
       FROM (${baseReportRows(access, actor, projectId)(bind)}) i JOIN issue_types t ON t.id=i.type_id
       WHERE i.id=${id} AND t.epic`
    : `SELECT v.id,v.name,v.project_id,v.start_date::text AS "plannedStart",v.release_date::text AS "plannedEnd",
              ${epoch(`v.start_date::timestamp AT TIME ZONE ${bind(zone)}`)} AS start,v.released
       FROM release_versions v WHERE v.id=${id} AND NOT v.archived
          AND ${reportProjectPredicate(access, actor, projectId, bind, 'v.project_id')}`;
  // A saved filter may span several projects, but it never gives access to targets in unrelated projects.
  const onBoard = board.filterId ? `WHERE t.project_id=${bind(board.projectId)}
    OR EXISTS (SELECT 1 FROM board_column_statuses m WHERE m.board_id=${bind(board.id)} AND m.project_id=t.project_id)
    OR EXISTS (SELECT 1 FROM (${rows(bind)}) i WHERE i.project_id=t.project_id)` : '';
  const {rows: [target]} = await client.query<Target>(
    `SELECT t.*,t.project_id AS "projectId",p.key AS "projectKey"
      FROM (${source}) t JOIN projects p ON p.id=t.project_id ${onBoard}`, values,
  );
  if (!target) throw missing(epic);
  return target;
}

function membership(field: MemberField, bind: Bind, target: Target) {
  const id = bind(target.id);
  const current = field === 'parentId'
    ? `SELECT id AS issue_id FROM issues WHERE parent_id=${id} AND deleted_at IS NULL`
    : `SELECT issue_id FROM release_issue_versions WHERE version_id=${id} AND field='fixVersions'`;
  const ref = field === 'fixVersions' ? bind(JSON.stringify([{id: target.id}])) : undefined;
  const contains = (side: string) => field === 'parentId'
    ? `h.${side}_value=to_jsonb(${id}::uuid)`
    : `report_version_snapshot(h.${side}_value) @> ${ref}::jsonb`;
  const history = `SELECT h.issue_id FROM issue_history h WHERE h.field='${field}'
    AND (${contains('old')} OR ${contains('new')})`;
  return {current, history};
}

async function readCandidates(client: PoolClient, rows: ReportRows, field: MemberField, target: Target,
  columns: ReadonlyMap<string, Column>, now: number, estimation: BoardEstimation,
  projects: ReturnType<AccessService['accessibleProjects']>,
) {
  // Keep indexed lookups for membership, but read the resulting heap pages in
  // physical order. The next statement can plan against an array of known size
  // even when a just-imported version still has an estimate of one member.
  await client.query(`SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off;
    SET LOCAL enable_indexscan=off; SET LOCAL enable_indexonlyscan=off;
    SET LOCAL enable_sort=off; SET LOCAL work_mem='24MB'`);
  const membershipValues: unknown[] = [];
  const {current, history} = membership(field, value => '$'+membershipValues.push(value), target);
  // Pass PostgreSQL's native UUID array representation straight back as a bind
  // value. Neither serializing individual IDs in JavaScript nor parsing JSON is needed.
  const {rows:[members]} = await client.query<{ids: string | null; former: string | null}>(`
    SELECT array_agg(issue_id)::text AS ids,(array_agg(issue_id) FILTER (WHERE NOT member))::text AS former
    FROM (
      SELECT issue_id,bool_or(current) AS member FROM (
        SELECT issue_id,true AS current FROM (${current}) live
        UNION ALL
        SELECT issue_id,false AS current FROM (${history}) former
      ) links GROUP BY issue_id
    ) membership`,membershipValues);
  if (!members?.ids) return {candidates: [], issues: []};

  const values: unknown[] = [];
  const bind: Bind = value => '$' + values.push(value);
  const source = rows(bind);
  const project = field === 'fixVersions' ? bind(target.projectId) : undefined;
  const ids = bind(members.ids);
  const member = members.former ? `i.id<>ALL(${bind(members.former)}::uuid[])` : 'true';
  const statuses = bind([...columns.keys()]);
  const cutoff = bind(now / 1000);
  // Legacy issue-count reports also display the story point estimate of each issue.
  const measure = boardEstimateSql(estimation.mode === 'issueCount' ? undefined : estimation, projects, bind);
  const historicalFields = estimation.mode === 'storyPoints' ? ",'storyPoints'" : '';
  const otherEstimate = estimation.mode === 'number' || estimation.mode === 'originalEstimate'
    ? ` OR (${estimateHistoryPredicate(estimation, bind, 'h')} AND i.estimate_allowed)` : '';
  const done = bind([...columns.keys()].filter(status => isBoardDone(columns,status)));
  const previewKey = field === 'fixVersions' ? bind(target.projectKey)+'::text' : 'p.key';
  const previewProjects = field === 'fixVersions' ? '' : 'JOIN projects p ON p.id=i.project_id';
  const sql = `
    WITH candidates AS MATERIALIZED (
      SELECT i.id,i.project_id,i.number,i.created_at,i.resolved_at,i.status_id,
        ${measure.expression} AS estimate,${measure.allowed} AS estimate_allowed,${member} AS member
      FROM (${source}) i ${measure.joins}
      WHERE i.id=ANY(${ids}::uuid[])
        AND i.status_id=ANY(${statuses}::uuid[]) AND i.created_at<=to_timestamp(${cutoff})
        AND i.type_id NOT IN (SELECT id FROM issue_types WHERE subtask)
        ${project ? 'AND i.project_id=' + project : ''}
    ), history AS (
      SELECT h.issue_id,array_agg(ROW(h.created_at,h.field,h.old_value,h.new_value)::report_scope_change
        ORDER BY h.created_at,h.id) AS changes
      FROM issue_history h JOIN candidates i ON i.id=h.issue_id
      WHERE (h.field IN ('statusId','${field}'${historicalFields})${otherEstimate})
        AND (h.reference_project_id IS NULL OR h.reference_project_id=i.project_id)
      GROUP BY h.issue_id
    ), trajectories AS (
      SELECT count(*)::int AS copies,i.created_at,i.resolved_at,i.status_id,i.estimate,i.member,h.changes
      FROM candidates i LEFT JOIN history h ON h.issue_id=i.id
      GROUP BY i.created_at,i.resolved_at,i.status_id,i.estimate,i.member,h.changes
    ), preview AS (
      SELECT i.id,${previewKey} || '-' || i.number AS key,${previewKey} AS project_key,i.number,i.estimate AS points,i.status_id
      FROM candidates i ${previewProjects}
      WHERE i.member ORDER BY project_key,i.number,i.id LIMIT ${issueLimit}
    )
    SELECT (SELECT json_agg(json_build_array(i.copies,${epoch('i.created_at')},${epoch('i.resolved_at')},
      i.status_id,i.estimate,i.member,i.changes)) FROM trajectories i) AS items,
      (SELECT json_agg(json_build_object('id',p.id,'key',p.key,'title',i.title,'points',p.points,
        'completed',p.status_id=ANY(${done}::uuid[])) ORDER BY p.project_key,p.number,p.id)
        FROM preview p CROSS JOIN LATERAL (SELECT title FROM issues WHERE id=p.id LIMIT 1) i) AS issues`;
  const {rows: [result]} = await client.query<{items: CandidateData[] | null; issues: ScopeReport['issues'] | null}>(sql, values);
  const candidates = (result!.items ?? []).map(([copies,created,resolved,status,points,member,changes]): Candidate => ({
    copies,created,resolved,status,points,member,
    changes: (changes ?? []).map(({at: timestamp,field:event,before:old,after:value}): Change => {
      const at = Date.parse(timestamp);
      if (event === field || event === 'statusId') return {at,field:event,old,new:value};
      return {at,field:'estimate',old:historicalEstimate(old,estimation),new:historicalEstimate(value,estimation)};
    }),
  }));
  return {candidates, issues:result!.issues ?? []};
}

async function readSprints(client: PoolClient, board: Board, rows: ReportRows, now: number, target: Target, field: MemberField) {
  const values: unknown[] = [board.id, now / 1000];
  const bind: Bind = value => '$' + values.push(value);
  let otherBoards = '';
  if (board.filterId) {
    const source = rows(bind);
    const {current, history} = membership(field, bind, target);
    const projectScope = field === 'fixVersions' ? 'AND i.project_id=' + bind(target.projectId) : '';
    otherBoards = `OR EXISTS (
      SELECT 1 FROM board_sprint_history h JOIN (${source}) i ON i.id=h.issue_id
      WHERE h.sprint_id=s.id AND NOT h.subtask
        AND (h.left_at IS NULL OR h.exit_outcome IN ('done_at_completion','carried_over'))
        ${projectScope}
        AND i.id IN (${current} UNION ${history})
    )`;
  }
  const {rows: result} = await client.query<Sprint>(`
    SELECT s.id,s.name,${epoch('s.started_at')} AS start,
      ${epoch('coalesce(s.completed_at,to_timestamp($2))')} AS "end",s.status='active' AS active
    FROM board_sprints s
    WHERE s.deleted_at IS NULL AND s.started_at IS NOT NULL AND s.started_at<=to_timestamp($2)
      AND (s.board_id=$1 ${otherBoards})
    ORDER BY s.started_at,s.id`, values);
  return result;
}

function isMember(field: MemberField, target: string, value: unknown): boolean {
  if (field === 'parentId') return value === target;
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; }
    catch { return false; }
  }
  return Array.isArray(value) && value.some((entry: unknown) =>
    typeof entry === 'object' && entry !== null && 'id' in entry && entry.id === target);
}

function points(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function timeline(row: Candidate, columns: ReadonlyMap<string, Column>, field: MemberField, target: string) {
  const history = row.changes;
  const firstRelation = history.find(change => change.field === field);
  const firstEstimate = history.find(change => change.field === 'estimate');
  const firstStatus = history.find(change => change.field === 'statusId');
  const synthesizeResolution = !firstStatus && isBoardDone(columns, row.status) && (row.resolved ?? 0) > row.created;
  const state: State = {
    member: firstRelation ? isMember(field, target, firstRelation.old) : row.member,
    points: firstEstimate ? points(firstEstimate.old) : row.points,
    column: synthesizeResolution ? 'todo' : typeof firstStatus?.old === 'string'
      ? columns.get(firstStatus.old) : columns.get(row.status),
  };
  const revisions: {at: number; state: State}[] = [];
  const revise = (at: number) => {
    if (revisions.at(-1)?.at === at) revisions[revisions.length - 1]!.state = {...state};
    else revisions.push({at, state: {...state}});
  };
  revise(row.created);
  const apply = (change: Change) => {
    if (change.field === field) state.member = isMember(field, target, change.new);
    else if (change.field === 'estimate') state.points = points(change.new);
    else if (change.field === 'statusId' && typeof change.new === 'string') state.column = columns.get(change.new);
    else return;
    revise(Math.max(row.created, change.at));
  };
  if (synthesizeResolution) {
    const resolved = row.resolved!;
    for (const change of history) if (change.at < resolved) apply(change);
    state.column = 'done';
    revise(resolved);
    for (const change of history) if (change.at >= resolved) apply(change);
  } else {
    for (const change of history) apply(change);
  }
  return revisions;
}

function sprintMembership(revisions: ReturnType<typeof timeline>) {
  // The sprint report credits the final completion of each item. An item removed
  // after completion retains its historical contribution to the sprint.
  const final = revisions.at(-1)!.state;
  let completed: number | undefined;
  let firstMember: number | undefined;
  let removedAfterCompletion: number | undefined;
  let before: State | undefined;
  for (const {at,state} of revisions) {
    if (state.member) firstMember ??= at;
    if (state.column === 'done' && before?.column !== 'done') completed = at;
    if (state.column !== 'done' && before?.column === 'done') {
      completed = undefined;
      removedAfterCompletion = undefined;
    }
    if (before?.member && !state.member && state.column === 'done') removedAfterCompletion = at;
    before = state;
  }
  const retroactive = final.member && final.column === 'done' && completed !== undefined &&
    firstMember !== undefined && completed < firstMember;
  return {completed, removedAfterCompletion, retroactive};
}

function startOfSprint(sprints: readonly Sprint[], time: number) {
  let low = 0;
  let high = sprints.length;
  while (low < high) {
    const middle = Math.floor((low+high)/2);
    if (sprints[middle]!.start <= time) low = middle+1;
    else high = middle;
  }
  return sprints[low-1]?.start;
}

function replay({candidates, issues}: Awaited<ReturnType<typeof readCandidates>>,
  columns: ReadonlyMap<string, Column>, field: MemberField,
  target: string, unit: ReportUnit, sprints: readonly Sprint[] | undefined, now: number,
) {
  const result = new Map<number, Delta>();
  const current = {scope: 0, completed: 0, remaining: 0, unestimated: 0};
  let issueCount = 0;
  let start = Infinity;
  let startedWork = Infinity;
  let maxEstimate = 0;
  const candidateCount = candidates.reduce((total,row) => total+row.copies,0);
  if (unit !== 'issues') {
    for (const row of candidates) {
      maxEstimate = Math.max(maxEstimate,row.points ?? 0);
      for (const change of row.changes) if (change.field === 'estimate')
        maxEstimate = Math.max(maxEstimate,points(change.old) ?? 0,points(change.new) ?? 0);
    }
  }
  // Existing estimates are finite doubles and may be very large. Aggregate in
  // scaled units only when there is a risk of overflow.
  const scale = maxEstimate > Number.MAX_VALUE / Math.max(1, candidateCount * 4) ? maxEstimate : 1;
  const display = (value: number) => Math.min(Number.MAX_VALUE, Math.max(0, value) * scale);
  const signed = (value: number) => Math.sign(value) * display(Math.abs(value));
  const amount = (value: number | null) => unit === 'issues' ? 1 : (value ?? 0) / scale;
  const add = (at: number, scope: number, done: number, credit = 0, velocity = 0) => {
    const delta = result.get(at) ?? {at,scope:0,done:0,credit:0,velocity:0};
    delta.scope += scope;
    delta.done += done;
    delta.credit += credit;
    delta.velocity += velocity;
    result.set(at,delta);
  };
  for (const row of candidates) {
    const column = columns.get(row.status);
    if (!column || row.created > now) continue;
    const count = amount(row.points) * row.copies;
    if (row.member) {
      issueCount += row.copies;
      current.scope += count;
      if (row.points === null) current.unestimated += row.copies;
      if (column === 'done') current.completed += count;
      else current.remaining += count;
    }

    const revisions = timeline(row,columns,field,target);
    const crediting = sprints && sprintMembership(revisions);
    const completion = crediting?.completed;
    const sprintStart = completion !== undefined && sprints ? startOfSprint(sprints,completion) : undefined;
    let opening: State | undefined;
    let previous = {scope: 0, done: 0};
    for (const {at,state} of revisions) {
      if (at > now) break;
      const member = state.member || crediting?.retroactive || crediting?.removedAfterCompletion !== undefined &&
        at >= crediting.removedAfterCompletion && state.column === 'done';
      if (sprintStart !== undefined && at <= sprintStart) opening = {...state,member};
      const scope = member && state.column ? amount(state.points) * row.copies : 0;
      const countedCompletion = !crediting || completion !== undefined && at >= completion;
      const done = member && state.column === 'done' && countedCompletion ? scope : 0;
      if (member && state.column) {
        start = Math.min(start,at);
        if (state.column !== 'todo') startedWork = Math.min(startedWork,at);
      }
      // Work added during a sprint does not contribute to velocity. Keep a
      // separate completion credit; a later reopen invalidates the older credit.
      const credit = completion === at ? done : 0;
      const velocity = credit && opening?.member && opening.column ? Math.min(credit,amount(opening.points)*row.copies) : 0;
      if (scope !== previous.scope || done !== previous.done || credit)
        add(at,scope-previous.scope,done-previous.done,credit,velocity);
      previous = {scope,done};
    }
    // A discrepancy in imported snapshots affects the historical line only.
    // The current totals always use the current, visible issue and its membership.
    if (!sprints) {
      const scope = row.member ? count : 0;
      const done = row.member && column === 'done' ? count : 0;
      if (previous.scope !== scope || previous.done !== done) add(now,scope-previous.scope,done-previous.done);
    }
  }
  return {
    deltas:[...result.values()].sort((a,b)=>a.at-b.at), current, issues, start, startedWork, display, signed,
    truncated:issueCount>issues.length,
  };
}

type Replay = ReturnType<typeof replay>;
const stamp = (at: number) => new Date(at).toISOString();

function versionForecast(kind: ScopeReport['kind'], dataset: Replay, target: Target, zone: string, now: number,
  calendar?: BoardCalendar,
) {
  const forecast: ScopeReport['forecast'] = {sprints:null,date:null};
  const {scope, completed, remaining} = dataset.current;
  if (kind !== 'versionReport' || target.released || scope <= 0 || completed/scope < 0.1 || remaining <= 0)
    return forecast;
  const format = new Intl.DateTimeFormat('en-CA',{timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit'});
  const date = (at: number) => format.format(at);
  const since = target.plannedStart ?? (Number.isFinite(dataset.start) ? date(dataset.start) : date(now));
  const working = calendar && workingDates(calendar);
  const seconds = Date.parse(date(now));
  const began = Date.parse(since);
  const elapsed = working ? working.between(began,seconds) : Math.round((seconds-began)/day);
  if (elapsed < 1) return forecast;
  const until = (velocity: number) => {
    const duration = Math.ceil(remaining*elapsed/(completed*velocity));
    const estimate = working ? working.advance(seconds,duration) : seconds + duration*day;
    return estimate < Date.parse('9999-12-31') ? stamp(estimate).slice(0,10) : null;
  };
  return {...forecast,date:until(1),optimisticDate:until(1.1),pessimisticDate:until(0.9)};
}

function timePoints(dataset: Replay, from: number, now: number) {
  if (!Number.isFinite(from) || from > now) return [];
  const result: Point[] = [];
  const {deltas, display, signed} = dataset;
  let index = 0;
  let scope = 0;
  let done = 0;
  while (deltas[index] && deltas[index]!.at <= from) {
    const delta = deltas[index++]!;
    scope += delta.scope;
    done += delta.done;
  }
  const add = (at: number, added: number) => result.push({
    at:stamp(at), sprintId:null, name:null, scope:display(scope), completed:display(done),
    remaining:display(scope-done), added:signed(added),
  });
  add(from,0);
  const stride = Math.max(1,Math.ceil((deltas.length-index)/(pointLimit-2)));
  let pending = 0;
  const first = index;
  for (; index < deltas.length; index++) {
    const delta = deltas[index]!;
    scope += delta.scope;
    done += delta.done;
    pending += delta.scope;
    if ((index-first+1)%stride === 0 || index === deltas.length-1) {
      add(delta.at,pending);
      pending = 0;
    }
  }
  if (result.at(-1)?.at !== stamp(now)) add(now,0);
  return result;
}

function sprintPoints(dataset: Replay, sprints: readonly Sprint[], now: number) {
  const {deltas, startedWork, display, signed} = dataset;
  const points: Point[] = [];
  const completed: number[] = [];
  let activeCredit: number | undefined;
  let index = 0;
  let scope = 0;
  let done = 0;
  function consume(at: number, inclusive: boolean) {
    let credit = 0;
    let velocity = 0;
    for (let row = deltas[index]; row && (row.at < at || inclusive && row.at === at); row = deltas[index]) {
      scope += row.scope;
      done += row.done;
      credit += row.credit;
      velocity += row.velocity;
      index++;
    }
    return {credit,velocity};
  }
  for (const [position, sprint] of sprints.entries()) {
    if (sprints[position+1] && sprints[position+1]!.start <= startedWork) continue;
    if (!Number.isFinite(startedWork) || scope === done && index === deltas.length) break;
    consume(sprint.start,false);
    const previous = scope;
    const following = sprints[position+1];
    const end = following?.start ?? now;
    const {credit,velocity} = consume(end,!following);
    if (sprint.active) activeCredit = velocity;
    else completed.push(velocity);
    points.push({
      at:stamp(Math.min(end,sprint.end)), sprintId:sprint.id, name:sprint.name,
      scope:display(scope), completed:display(credit), remaining:display(scope-done), added:signed(scope-previous),
    });
  }
  const mean = (values: number[]) => values.reduce((total,value) => total+value,0) / values.length;
  let sample = completed.slice(-3);
  let velocity = mean(sample);
  if (activeCredit !== undefined && (sample.length === 0 || activeCredit > velocity)) {
    sample = [...sample.slice(-2),activeCredit];
    velocity = mean(sample);
  }
  const remaining = dataset.current.remaining;
  const forecast = remaining > 0 && velocity > 0 ? Math.ceil(remaining/velocity) : null;
  return {points,sprints:forecast !== null && Number.isSafeInteger(forecast) ? forecast : null};
}

export async function readScopeReport(client: PoolClient, actor: Actor, access: AccessService, board: Board,
  zone: string, now: number, query: ScopeReportQuery, rows: ReportRows,
): Promise<ScopeReport> {
  const {kind} = query;
  const sprintReport = kind === 'epicBurndown' || kind === 'releaseBurndown';
  if ((sprintReport || kind === 'epicReport') && board.kind !== 'scrum')
    throw new ApiError(400,'SCRUM_BOARD_REQUIRED','This report requires a Scrum board');
  const target = await readTarget(client,actor,access,board,zone,query,rows);
  const field = isEpic(query) ? 'parentId' : 'fixVersions';
  const {unit, estimation, metric} = reportEstimation(board.presentation?.estimation, query.unit);
  const calendar = board.presentation?.calendar ?? undefined;
  const outputUnit = estimation.mode === 'issueCount' ? 'issues' : unit;
  const columns = await readReportColumns(client,board.id);
  const candidates = await readCandidates(client,rows,field,target,columns,now,estimation,
    access.accessibleProjects(actor,'issue.view','read'));
  const sprints = sprintReport ? await readSprints(client,board,rows,now,target,field) : undefined;
  const dataset = replay(candidates,columns,field,target.id,outputUnit,sprints,now);
  const {current,display,issues,truncated,start} = dataset;
  let forecast = versionForecast(kind,dataset,target,zone,now,calendar);
  let points: Point[];
  if (sprints) {
    const data = sprintPoints(dataset,sprints,now);
    points = data.points;
    forecast = {...forecast,sprints:data.sprints};
  } else points = timePoints(dataset,target.start ?? start,now);
  return {
    kind, id:target.id, name:target.name, unit, ...metric, ...(calendar && {timeZone:zone}), totals:{
      scope:display(current.scope), completed:display(current.completed), remaining:display(current.remaining), unestimated:current.unestimated,
    }, forecast, points, issues, truncated,
    plannedStart:target.plannedStart, plannedEnd:target.plannedEnd,
  };
}
