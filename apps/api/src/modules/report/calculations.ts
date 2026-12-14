import type {
  BurndownReport, BurnupReport, ReportIssue, ReportUnit, SprintExitOutcome, SprintReport,
} from '@taskcup/shared';

export type Membership = {
  issue: ReportIssue;
  entered: number;
  left: number | null;
  startPoints: number | null;
  endPoints: number | null;
  startDone: boolean;
  doneAtExit: boolean | null;
  currentDone: boolean;
  outcome: SprintExitOutcome | null;
  changes: { at: number; points?: number | null; done?: boolean }[];
};

const completion = (outcome: Membership['outcome']) =>
  outcome === 'done_at_completion' || outcome === 'carried_over';

function sprintDeltas(memberships: readonly Membership[], start: number, stop: number, unit: ReportUnit) {
  const deltas = new Map<number, {scope: number; completed: number}>();
  const add = (at: number, scope: number, completed: number) => {
    const previous = deltas.get(at);
    deltas.set(at, {scope: scope + (previous?.scope ?? 0), completed: completed + (previous?.completed ?? 0)});
  };
  add(start, 0, 0);
  add(stop, 0, 0);
  for (const m of memberships) {
    if (m.issue.subtask || m.entered > stop || (m.left !== null && m.left <= start && !completion(m.outcome)))
      continue;
    const entry = Math.max(start, m.entered);
    let points = m.startPoints;
    let done = m.startDone;
    const estimate = () => unit === 'issues' ? 1 : points ?? 0;
    const completed = () => done ? estimate() : 0;
    add(entry, estimate(), completed());

    for (const change of m.changes) {
      if (change.at < entry || change.at > stop || (m.left !== null && change.at > m.left)) continue;
      const before = estimate();
      const beforeDone = completed();
      if (change.points !== undefined) points = change.points;
      if (change.done !== undefined) done = change.done;
      if (before !== estimate() || beforeDone !== completed())
        add(change.at, estimate() - before, completed() - beforeDone);
    }

    if (m.left !== null && m.left >= entry && m.left <= stop) {
      const before = estimate();
      const beforeDone = completed();
      points = m.endPoints;
      done = m.doneAtExit ?? done;
      const keep = completion(m.outcome);
      add(m.left, (keep ? estimate() : 0) - before, (keep ? completed() : 0) - beforeDone);
    }
  }
  return deltas;
}

export function burnup(
  memberships: readonly Membership[], start: number, stop: number, unit: ReportUnit,
): BurnupReport['points'] {
  let scope = 0;
  let completed = 0;
  return [...sprintDeltas(memberships, start, stop, unit)].sort(([a], [b]) => a - b).map(([at, delta]) => {
    scope += delta.scope;
    completed += delta.completed;
    return {at: new Date(at).toISOString(), scope: Math.max(0, scope), completed: Math.max(0, completed)};
  });
}

export function burndown(
  memberships: readonly Membership[],
  start: number,
  stop: number,
  target: number,
  unit: ReportUnit,
  plannedStart = start,
): BurndownReport['points'] {
  const deltas = new Map([...sprintDeltas(memberships, start, stop, unit)]
    .map(([at, {scope, completed}]) => [at, scope - completed]));
  for (const at of [plannedStart, target]) if (!deltas.has(at)) deltas.set(at, 0);
  const commitment = deltas.get(start) ?? 0;
  let remaining = 0;
  return [...deltas].sort(([a], [b]) => a - b).map(([at, delta]) => {
    remaining += delta;
    const elapsed = at - plannedStart;
    const duration = target - plannedStart;
    return {
      at: new Date(at).toISOString(),
      remaining: at >= start && at <= stop ? Math.max(0, remaining) : null,
      ideal: at < plannedStart || at > target ? null
        : elapsed === 0 ? commitment : commitment * (1 - elapsed / duration),
    };
  });
}

export function velocity(memberships: readonly Membership[], start: number) {
  const starting = new Map<string, number>();
  const completed = new Map<string, number>();
  for (const m of memberships) {
    if (m.issue.subtask) continue;
    if (m.entered <= start && (m.left === null || m.left > start || completion(m.outcome))) {
      starting.set(m.issue.id, m.startPoints ?? 0);
    }
    if (completion(m.outcome) && m.doneAtExit) completed.set(m.issue.id, m.endPoints ?? 0);
  }
  const sum = (values: Map<string, number>) => [...values.values()].reduce((total, points) => total + points, 0);
  return { committed: sum(starting), completed: sum(completed) };
}

export function sprintGroups(memberships: readonly Membership[], start: number): Omit<SprintReport, 'kind' | 'sprintId'> {
  const first = new Map<string, Membership>();
  const last = new Map<string, Membership>();
  for (const m of memberships) {
    if (m.left !== null && m.left <= start && !completion(m.outcome)) continue;
    const initial = first.get(m.issue.id);
    if (!initial || m.entered < initial.entered) first.set(m.issue.id, m);
    const latest = last.get(m.issue.id);
    if (!latest || m.entered >= latest.entered) last.set(m.issue.id, m);
  }
  const done: SprintReport['done'] = [];
  const incomplete: SprintReport['incomplete'] = [];
  const removed: SprintReport['removed'] = [];
  for (const [id, m] of last) {
    const initial = first.get(id)!;
    const issue = {
      ...m.issue,
      added: initial.entered > start,
      initialPoints: m.issue.subtask ? null : initial.startPoints,
      points: m.issue.subtask ? null : m.left !== null ? m.endPoints : m.issue.points,
    };
    if (m.outcome && !completion(m.outcome)) removed.push({ ...issue, outcome: m.outcome });
    else if (m.outcome ? m.doneAtExit : m.currentDone) done.push(issue);
    else incomplete.push(issue);
  }
  const sum = (rows: SprintReport['done']) => rows.reduce((total, row) => total + (row.points ?? 0), 0);
  return {
    done, incomplete, removed,
    totals: { committed: velocity(memberships, start).committed, completed: sum(done), incomplete: sum(incomplete), removed: sum(removed) },
  };
}
