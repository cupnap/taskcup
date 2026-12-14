import {describe, expect, it} from 'vitest';
import type {TimelineRow} from '@taskcup/shared';
import {buildTimelineLayout, shiftedTimelineDates, timelineWindow, type TimelineLayoutInput} from './calendar';

const row = (key: string, fields: Partial<TimelineRow> = {}): TimelineRow => ({
  id: key, key, title: 'График поставок', number: 1, parentId: null, epic: false, color: null, status: 'todo',
  startDate: null, dueDate: null, rolledUpStart: null, rolledUpEnd: null, sprintId: null,
  hierarchyLevel: 0, canEditDates: true, version: '1830000000.123456', sprintDates: null,
  progress: {done: 0, total: 0}, ...fields,
});

const input: TimelineLayoutInput = {
  rows: [], dependencies: [], sprints: [], releases: [],
  start: '2028-02-01', days: 60, scale: 'months', today: '2028-02-20',
};

describe('Timeline calendar', () => {
  it('aligns the ruler to Mondays, real months and real quarters including leap years', () => {
    const week = timelineWindow('2028-03-01', 'weeks');
    const quarter = timelineWindow('2028-03-01', 'quarters');
    expect(week).toEqual({start: '2028-02-14', end: '2028-03-26', days: 42});
    expect(quarter.start).toBe('2027-10-01');
    expect(quarter.end).toBe('2028-12-31');
    const layout = buildTimelineLayout(input);
    expect(layout.ticks.slice(0, 2).map(({width}) => width / layout.dayWidth)).toEqual([29, 31]);
    expect(layout.todayX).toBe(19.5 * layout.dayWidth);
  });

  it('groups issue rows and routes conflicts between collapsed parents using child dates', () => {
    const first = row('ROAD-1', {epic: true, startDate: '2028-02-01', dueDate: '2028-02-06'});
    const second = row('ROAD-2', {epic: true, startDate: '2028-02-09', dueDate: '2028-02-21'});
    const child = row('ROAD-3', {parentId: first.id, startDate: '2028-02-07', dueDate: '2028-02-12'});
    const target = row('ROAD-4', {parentId: second.id, startDate: '2028-02-11', dueDate: '2028-02-14'});
    const dependency = {id: 'block', sourceId: child.id, targetId: target.id, sourceKey: child.key, targetKey: target.key, conflict: false};
    const data = {...input, rows: [child, target, first, second], dependencies: [dependency]};
    expect(buildTimelineLayout(data).rows.map(({row, depth}) => [row.id, depth])).toEqual([
      [first.id, 0], [child.id, 1], [second.id, 0], [target.id, 1],
    ]);
    const collapsed = buildTimelineLayout({...data, collapsed: new Set([first.id, second.id])});
    expect(collapsed.rows.map(({row}) => row.id)).toEqual([first.id, second.id]);
    expect(collapsed.dependencies).toMatchObject([{dependency, conflict: true}]);
    const resolved = {...dependency, conflict: true};
    expect(collapsed.collapsedDependencies).toEqual(new Map([[first.id, [resolved]], [second.id, [resolved]]]));
    const sameEpic = {...data, rows: [child, {...target, parentId: first.id}, first], collapsed: new Set([first.id])};
    expect(buildTimelineLayout(sameEpic).dependencies).toEqual([]);
    expect(buildTimelineLayout(sameEpic).collapsedDependencies.get(first.id)).toEqual([resolved]);
    expect(buildTimelineLayout({...sameEpic, rows: [child, first]}).collapsedDependencies.size).toBe(0);
    expect(buildTimelineLayout({...sameEpic, showDependencies: false}).collapsedDependencies.size).toBe(0);
  });

  it('clips sprint spans and separates coincident release markers without affecting schedule mode', () => {
    const sprint = {id: 'sprint', name: 'Ночная погрузка', status: 'active' as const, startDate: '2028-01-28', endDate: '2028-02-05'};
    const planned = row('ROAD-5', {sprintId: sprint.id, sprintDates: {startDate: sprint.startDate, endDate: sprint.endDate}});
    const releases = [
      {id: 'r1', name: 'Склад', releaseDate: '2028-02-05', released: false},
      {id: 'r2', name: 'Доставка', releaseDate: '2028-02-05', released: true},
    ];
    const data = {...input, rows: [planned], sprints: [sprint], releases, scheduleBySprint: true};
    const layout = buildTimelineLayout(data);
    expect(layout.rows[0]?.dates).toEqual({startDate: sprint.startDate, dueDate: sprint.endDate});
    expect(layout.sprints[0]?.bar).toEqual({x: 0, width: 5 * layout.dayWidth});
    expect(layout.releases[0]?.y).toBeLessThan(layout.releases[1]!.y);
    const hidden = buildTimelineLayout({...data, showSprintLanes: false, showReleases: false});
    expect([hidden.sprints.length, hidden.releases.length]).toEqual([0, 0]);
    expect(hidden.rows[0]?.dates).toEqual(layout.rows[0]?.dates);
  });

  it('preserves duration across leap day and stops either handle from reversing the interval', () => {
    const dates = {startDate: '2028-02-27', dueDate: '2028-03-01'};
    expect(shiftedTimelineDates(dates, 'move', 2)).toEqual({startDate: '2028-02-29', dueDate: '2028-03-03'});
    expect(shiftedTimelineDates(dates, 'start', 9)).toEqual({startDate: dates.dueDate, dueDate: dates.dueDate});
    expect(shiftedTimelineDates(dates, 'end', -9)).toEqual({startDate: dates.startDate, dueDate: dates.startDate});
    expect(shiftedTimelineDates({startDate: '9999-12-27', dueDate: '9999-12-29'}, 'move', 5)).toEqual({
      startDate: '9999-12-29', dueDate: '9999-12-31',
    });
  });

  it('keeps the assigned sprint schedule when calendar lanes are outside the period', () => {
    const planned = row('ROAD-9', {
      sprintId: 'january', sprintDates: {startDate: '2028-01-03', endDate: '2028-01-14'},
      startDate: '2028-02-18', dueDate: '2028-02-20',
    });
    const layout = buildTimelineLayout({...input, rows: [planned], scheduleBySprint: true});
    expect(layout.rows[0]).toMatchObject({
      fromSprint: true, dates: {startDate: '2028-01-03', dueDate: '2028-01-14'}, bar: null,
    });
  });

  it('hides child schedule bars when project planning is off and keeps the hierarchy visible', () => {
    const epic = row('ROAD-7', {epic: true, hierarchyLevel: 1, dueDate: '2028-02-25'});
    const child = row('ROAD-8', {parentId: epic.id, dueDate: '2028-02-25'});
    const data = {...input, rows: [child, epic], childScheduling: 'off' as const};
    const layout = buildTimelineLayout(data);
    expect(layout.rows.map(({row, depth, dates}) => [row.id, depth, dates?.dueDate])).toEqual([
      [epic.id, 0, epic.dueDate], [child.id, 1, undefined],
    ]);
  });
});
