import type {
  BoardCalendar, PlanAllocation, PlanCapacity, PlanDependency, PlanIteration, PlanPlanning, PlanScheduleRequest,
  PlanScheduleResult, PlanTeam, PlanWorkItem,
} from '@taskcup/shared';

const dayMs = 86_400_000;
const dayNumber = (day:string) => Date.parse(day + 'T00:00:00Z') / dayMs;
const firstDay = dayNumber('0001-01-01');
const lastDay = dayNumber('9999-12-31');
function isoDay(day: number) {
  return day >= firstDay && day <= lastDay ? new Date(day * dayMs).toISOString().slice(0,10) : null;
}

type Range = {start:string;end:string};
type Load = PlanCapacity['iterations'][number];
export type PlanningCalendars = {site:BoardCalendar; boards:ReadonlyMap<string,BoardCalendar>; hoursPerDay:number};

class WorkingDays {
  private readonly weekdays:ReadonlySet<number>;
  private readonly holidays:ReadonlySet<number>;

  constructor(calendar:BoardCalendar) {
    this.weekdays = new Set(calendar.weekdays);
    // Sprint, target and holiday values are local dates in the calendar's
    // zone. UTC ordinals let us count those dates across DST without offsets.
    this.holidays = new Set(calendar.holidays.map(dayNumber).filter(day => this.weekdays.has(this.weekday(day))));
  }

  private weekday(day:number) {
    return ((day + 3) % 7 + 7) % 7 + 1;
  }

  private works(day:number) {
    return this.weekdays.has(this.weekday(day)) && !this.holidays.has(day);
  }

  count(start:string,end:string) {
    return this.countOrdinals(dayNumber(start),dayNumber(end));
  }

  private countOrdinals(from:number,to:number) {
    if (to < from) return 0;
    const weeks = Math.floor((to - from + 1) / 7);
    let days = weeks * this.weekdays.size;
    for (let day = from + weeks * 7; day <= to; day++) days += Number(this.weekdays.has(this.weekday(day)));
    for (const holiday of this.holidays) days -= Number(holiday >= from && holiday <= to);
    return days;
  }

  bounds(start:string,end:string):Range | undefined {
    const from = dayNumber(start);
    const to = dayNumber(end);
    let first = from;
    let last = to;
    while (first <= to && !this.works(first)) first++;
    if (first > to) return;
    while (last >= first && !this.works(last)) last--;
    return {start:isoDay(first)!,end:isoDay(last)!};
  }

  span(start:string,duration:number,deadline:string|null) {
    const from = dayNumber(start);
    const to = deadline ? dayNumber(deadline) : lastDay;
    const days = Math.max(1,duration);
    if (this.countOrdinals(from,to) < days) return;
    let low = from;
    let high = to;
    while (low < high) {
      const mid = Math.floor((low+high)/2);
      if (this.countOrdinals(from,mid) >= days) high = mid;
      else low = mid+1;
    }
    return this.bounds(start,isoDay(low)!);
  }
}

function workingCalendars(teams:PlanTeam[], calendars:PlanningCalendars) {
  const site = new WorkingDays(calendars.site);
  const boards = new Map([...calendars.boards].map(([id,calendar]) => [id,new WorkingDays(calendar)]));
  return {site,forTeam:(team:PlanTeam) => boards.get(team.boardId?.toLowerCase() ?? '') ?? site};
}

function estimate(item: CapacityItem, team: PlanTeam) {
  if (team.unit === 'points') return item.estimate;
  return item.originalEstimate === null ? null : item.originalEstimate / 3600;
}

function teamMatcher(teams: PlanTeam[]) {
  const byIssue = new Map(teams.flatMap(team => (team.issueIds ?? []).map(id => [id,team] as const)));
  const byTeam = new Map(teams.flatMap(team => team.teamId ? [[team.teamId,team] as const] : []));
  const byBoard = new Map<string, PlanTeam | undefined>();
  for (const team of teams) if (team.boardId) byBoard.set(team.boardId,byBoard.has(team.boardId) ? undefined : team);
  return (item: CapacityItem) => byIssue.get(item.id) || (item.teamId && byTeam.get(item.teamId)) ||
    (item.sprintBoardId && byBoard.get(item.sprintBoardId)) ||
    (teams.length === 1 && !teams[0]!.teamId && !teams[0]!.boardId ? teams[0] : undefined);
}

function allocationHours(allocation: PlanAllocation, available:number, hoursPerDay:number) {
  if (allocation.unit === 'percent') return available * allocation.amount / 100;
  return allocation.amount * (allocation.unit === 'days' ? hoursPerDay : 1);
}

function workingCapacity(team:PlanTeam, nominal:number, workingHours:number) {
  if (!workingHours) return 0;
  return team.unit === 'hours' ? Math.min(nominal,workingHours * team.members) : nominal;
}

function loadFor(
  iteration: PlanIteration, team: PlanTeam, allocations: PlanAllocation[], hoursPerDay: number, calendar:WorkingDays,
): Load {
  const workingHours = calendar.count(iteration.start,iteration.end) * hoursPerDay;
  const capacity = workingCapacity(team,iteration.capacity ?? team.capacity,workingHours);
  const personalHours = team.unit === 'hours' ? capacity / team.members : workingHours;
  const people = new Map<string, {personId:string;allocated:number;available:number}>();
  let allocated = 0;
  for (const entry of allocations) {
    const person = people.get(entry.personId) ?? {personId:entry.personId,available:personalHours,allocated:0};
    const hours = allocationHours(entry,personalHours,hoursPerDay);
    person.allocated += hours;
    people.set(person.personId,person);
    if (entry.kind !== 'epic')
      allocated += team.unit === 'hours' ? hours : personalHours > 0 ? (hours / personalHours) * capacity / team.members : 0;
  }
  return {
    id:iteration.id,teamId:team.id,capacity,planned:0,allocated,unestimated:0,unassignedIssues:0,
    overloaded:false,people:[...people.values()],
  };
}

function addTo<T>(map: Map<string,T[]>, key:string, value:T) {
  let values = map.get(key);
  if (!values) {
    values = [];
    map.set(key,values);
  }
  values.push(value);
}

export function capacityFor(
  resources: PlanPlanning, items: CapacityItem[], calendars: PlanningCalendars, ignored = new Set<string>(),
) {
  const {forTeam} = workingCalendars(resources.teams,calendars);
  const teams = new Map(resources.teams.map(team => [team.id,team]));
  const allocations = new Map<string, PlanAllocation[]>();
  for (const allocation of resources.allocations) addTo(allocations,allocation.iterationId,allocation);
  const byTeam = new Map<string, {iteration:PlanIteration;load:Load}[]>();
  const iterations = resources.iterations.map(iteration => {
    const team = teams.get(iteration.teamId)!;
    const load = loadFor(iteration,team,allocations.get(iteration.id) ?? [],calendars.hoursPerDay,forTeam(team));
    addTo(byTeam,team.id,{iteration,load});
    return load;
  });
  const matchTeam = teamMatcher(resources.teams);
  for (const item of items) {
    if (item.level !== 0 || item.statusCategory === 'done' || ignored.has(item.id)) continue;
    const team = matchTeam(item);
    if (!team) continue;
    const candidates = byTeam.get(team.id) ?? [];
    const sprint = item.sprintId && candidates.find(({iteration}) => iteration.sprintId === item.sprintId);
    const {start,end} = item;
    const calendar = forTeam(team);
    // A due date in the sprint flags unassigned work, without reserving
    // capacity. Date-based iterations still include non-working dates.
    if (!item.sprintId && end) {
      for (const {iteration,load} of candidates)
        if (iteration.sprintId && iteration.start <= end && end <= iteration.end) load.unassignedIssues++;
    }
    const overlapping = sprint || !start || !end ? [] : candidates.filter(({iteration}) =>
      !iteration.sprintId && start <= iteration.end && end >= iteration.start);
    const working = overlapping.filter(({iteration}) =>
      calendar.count(start! > iteration.start ? start! : iteration.start,end! < iteration.end ? end! : iteration.end) > 0);
    const matches = sprint ? [sprint] : working.length ? working : overlapping;
    const amount = estimate(item,team);
    for (const {load} of matches) {
      if (amount === null) load.unestimated++;
      else load.planned += amount / matches.length;
    }
  }
  for (const load of iterations) {
    load.overloaded = load.planned + load.allocated > load.capacity ||
      load.people.some(person => person.allocated > person.available);
  }
  return iterations;
}

type Bucket = Range & {remaining:number;limit:number};
type Reason = PlanScheduleResult['unscheduled'][number]['reason'];
export type CapacityItem = Pick<PlanWorkItem,
  'id'|'level'|'teamId'|'sprintId'|'sprintBoardId'|'start'|'end'|'statusCategory'|'estimate'|'originalEstimate'>;

function allocate(buckets: Bucket[], earliest:string, amount:number, deadline:string|null, calendar:WorkingDays): Range | undefined {
  let left = amount;
  let first: string | undefined;
  const deductions: {bucket:Bucket;amount:number}[] = [];
  for (const bucket of buckets) {
    const end = deadline && deadline < bucket.end ? deadline : bucket.end;
    const start = bucket.start < earliest ? earliest : bucket.start;
    if (end < start || bucket.remaining <= 0 || bucket.limit <= 0) continue;
    const range = calendar.bounds(start,end);
    if (!range) continue;
    const ratio = calendar.count(range.start,range.end) / calendar.count(bucket.start,bucket.end);
    const used = Math.min(left,bucket.remaining,bucket.limit * ratio);
    first ??= range.start;
    deductions.push({bucket,amount:used});
    left -= used;
    if (left > 1e-8) continue;
    for (const entry of deductions) entry.bucket.remaining -= entry.amount;
    return {start:first,end:range.end};
  }
}

function bucketsFor(resources:PlanPlanning, capacity:Load[], start:string, calendars:PlanningCalendars, calendarFor:(team:PlanTeam) => WorkingDays) {
  const result = new Map<string, Bucket[]>();
  const loads = new Map(capacity.map(load => [load.id,load]));
  const teamById = new Map(resources.teams.map(team => [team.id,team]));
  for (const iteration of resources.iterations) {
    const load = loads.get(iteration.id)!;
    const team = teamById.get(iteration.teamId)!;
    addTo(result,team.id,{
      start:iteration.start,end:iteration.end,remaining:Math.max(0,load.capacity - load.planned - load.allocated),
      limit:load.capacity / team.members,
    });
  }
  for (const team of resources.teams) {
    const calendar = calendarFor(team);
    const buckets = (result.get(team.id) ?? []).sort((a,b) => a.start.localeCompare(b.start));
    let next = Math.max(dayNumber(start),buckets.length ? dayNumber(buckets.at(-1)!.end) + 1 : dayNumber(start));
    for (let index = 0; index < 26; index++) {
      const from = isoDay(next);
      const to = isoDay(next + team.iterationDays - 1);
      if (!from || !to) break;
      const capacity = workingCapacity(team,team.capacity,calendar.count(from,to) * calendars.hoursPerDay);
      if (capacity > 0) buckets.push({start:from,end:to,remaining:capacity,limit:capacity / team.members});
      next += team.iterationDays;
    }
    result.set(team.id,buckets);
  }
  return result;
}

export function createSchedule(
  input: PlanScheduleRequest, resources:PlanPlanning, items:PlanWorkItem[], dependencies:PlanDependency[],
  calendars:PlanningCalendars, truncated:boolean,
): PlanScheduleResult {
  const explicit = new Set(input.issueIds?.map(id => id.toLowerCase()));
  const targets = new Map(items.filter(item => item.canEdit && item.statusCategory !== 'done' &&
    (!explicit.size || explicit.has(item.id)) &&
    (input.overwrite || !item.targetDates.start || !item.targetDates.end)).map(item => [item.id,item]));
  const targetIds = new Set(targets.keys());
  const {site,forTeam} = workingCalendars(resources.teams,calendars);
  const load = capacityFor(resources,items,calendars,targetIds);
  const buckets = bucketsFor(resources,load,input.start,calendars,forTeam);
  const matchTeam = teamMatcher(resources.teams);
  const releaseByVersion = new Map(resources.releases.flatMap(release =>
    release.versionIds.map(version => [version,release] as const)));
  const releaseByIssue = new Map(resources.releases.flatMap(release =>
    (release.issueIds ?? []).map(issue => [issue,release] as const)));
  const versionDates = new Map(resources.versions?.map(version => [version.id,version]));
  const itemsById = new Map(items.map(item => [item.id,item]));
  const blocked = new Map<string,string[]>();
  const predecessors = new Map<string,string[]>();
  const waiting = new Map<string,number>();
  for (const dependency of dependencies) {
    if (!targets.has(dependency.toId) || !itemsById.has(dependency.fromId)) continue;
    addTo(predecessors,dependency.toId,dependency.fromId);
    if (targets.has(dependency.fromId)) {
      addTo(blocked,dependency.fromId,dependency.toId);
      waiting.set(dependency.toId,(waiting.get(dependency.toId) ?? 0) + 1);
    }
  }
  const ready = [...targets.values()].filter(({id}) => !waiting.has(id));
  const changes: PlanScheduleResult['changes'] = [];
  const unscheduled: PlanScheduleResult['unscheduled'] = [];
  const finish = new Map<string,string>();
  const failed = new Set<string>();
  for (const item of ready) {
    targets.delete(item.id);
    const prerequisite = predecessors.get(item.id) ?? [];
    const pinnedStart = input.overwrite ? null : item.targetDates.start;
    const pinnedEnd = input.overwrite ? null : item.targetDates.end;
    let earliest: string | null = input.start;
    let waitReason: Reason | undefined;
    for (const id of prerequisite) {
      const previous = itemsById.get(id)!;
      if (previous.statusCategory === 'done') continue;
      const end = finish.get(id) ?? previous.targetDates.end ?? previous.end;
      if (failed.has(id) || !end || (pinnedStart && end >= pinnedStart)) {
        waitReason = failed.has(id) || !end ? 'dependency' : 'dependencyDates';
        earliest = null;
        break;
      }
      if (end >= earliest) earliest = isoDay(dayNumber(end) + 1);
      if (!earliest) break;
    }
    const team = matchTeam(item);
    const calendar = team ? forTeam(team) : site;
    const effort = team && estimate(item,team);
    const release = releaseByIssue.get(item.id) ?? item.releases.map(({id}) => releaseByVersion.get(id)).find(Boolean);
    const constituents = (release?.versionIds ?? item.releases.map(({id}) => id)).map(id => versionDates.get(id));
    const startBoundary = release?.start ?? constituents.flatMap(value => value?.start ?? []).sort()[0];
    const endBoundary = release?.end ?? constituents.flatMap(value => value?.end ?? []).sort().at(-1);
    const fallbackStart = item.targetDates.start ?? item.sprintStart ?? item.start ?? startBoundary;
    const fallbackEnd = item.targetDates.end ?? item.sprintEnd ?? item.end ?? endBoundary;
    const unblocked = pinnedStart && pinnedStart > input.start ? pinnedStart : input.start;
    if (earliest && pinnedStart && pinnedStart > earliest) earliest = pinnedStart;
    const effortBased = effort != null && effort > 0 && team;
    const days = fallbackStart && fallbackEnd ? calendar.count(fallbackStart,fallbackEnd) : undefined;
    // The calendar limits the work inside the window; pinned dates remain
    // the boundaries even when the team doesn't work on those dates.
    const range = !earliest ? undefined : effortBased
      ? allocate(buckets.get(team.id) ?? [],earliest,effort,pinnedEnd,calendar)
      : days !== undefined ? calendar.span(earliest,days,pinnedEnd) : undefined;
    if (range) {
      const patch = {start:pinnedStart ?? range.start,end:pinnedEnd ?? range.end};
      finish.set(item.id,patch.end);
      if (patch.start !== item.targetDates.start || patch.end !== item.targetDates.end)
        changes.push({issueId:item.id,key:item.key,revision:item.revision,patch});
    } else {
      failed.add(item.id);
      const needed = effortBased ? 1 : Math.max(1,days ?? 0);
      const fits = (from:string) => !pinnedEnd || calendar.count(from,pinnedEnd) >= needed;
      const reason:Reason = !earliest ? waitReason ?? 'dependency'
        : !effortBased && days === undefined ? 'noEstimate'
          : fits(earliest) ? 'capacity'
            : earliest > unblocked && fits(unblocked) ? 'dependencyDates' : 'dueDate';
      unscheduled.push({issueId:item.id,key:item.key,reason});
    }
    for (const id of blocked.get(item.id) ?? []) {
      const left = waiting.get(id)! - 1;
      waiting.set(id,left);
      if (!left) ready.push(targets.get(id)!);
    }
  }
  for (const item of targets.values()) unscheduled.push({issueId:item.id,key:item.key,reason:'cycle'});
  return {changes,unscheduled,truncated};
}
