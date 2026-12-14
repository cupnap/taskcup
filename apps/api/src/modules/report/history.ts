import type { IssueStatusCategory } from '@taskcup/shared';

export type IssueChange = {
  at: number;
  field: string;
  before: unknown;
  after: unknown;
};

export type Revision<T> = { at: number; value: T };
export type Timeline<T> = Map<string, Revision<T>[]>;
export type StatusCategories = Timeline<IssueStatusCategory>;

function firstAfter<T>(revisions: readonly Revision<T>[], time: number) {
  let low = 0;
  let high = revisions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (revisions[middle]!.at <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function valueAt<T>(revisions: readonly Revision<T>[] | undefined, time: number) {
  if (revisions?.length) return revisions[firstAfter(revisions, time) - 1]?.value;
}

export function* segments<T>(
  revisions: readonly Revision<T>[] | undefined,
  start: number,
  end: number,
) {
  if (!revisions?.length || start >= end) return;
  let index = firstAfter(revisions, start);
  let previous = start;
  let value = revisions[index - 1]?.value;
  while (index < revisions.length && revisions[index]!.at < end) {
    const next = revisions[index++]!;
    if (value !== undefined && previous < next.at) yield { start: previous, end: next.at, value };
    previous = next.at;
    value = next.value;
  }
  if (value !== undefined && previous < end) yield { start: previous, end, value };
}

export function addRevision<T>(timeline: Timeline<T>, id: string, revision: Revision<T>) {
  const values = timeline.get(id);
  if (values) {
    if (values.at(-1)?.value !== revision.value) values.push(revision);
  } else {
    timeline.set(id, [revision]);
  }
}

export function statusRevisions(changes: readonly IssueChange[], current: string): Revision<string>[] {
  const transitions = changes.filter(change => change.field === 'statusId');
  const initial = transitions[0]?.before;
  const revisions = [{ at: Number.NEGATIVE_INFINITY, value: typeof initial === 'string' ? initial : current }];
  for (const change of transitions) {
    if (typeof change.after === 'string') revisions.push({ at: change.at, value: change.after });
  }
  return revisions;
}
