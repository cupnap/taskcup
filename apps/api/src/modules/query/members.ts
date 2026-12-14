import {readablePermissionGroupMembersSql} from '../../core';
import type {QueryFieldAudience} from './fields';

type MembershipContext = QueryFieldAudience & {bind(value: unknown): string};
type MembersSource = (reference: string, context: MembershipContext) => string | undefined;
const sources = new Set<MembersSource>();

export function registerQueryMembersSource(source: MembersSource) {
  sources.add(source);
  return () => sources.delete(source);
}

export function queryMembersSql(reference: string, context: MembershipContext) {
  const matches = [readablePermissionGroupMembersSql(context.bind(reference), context.bind(context.actorId))];
  for (const source of sources) {
    const found = source(reference, context);
    if (found) matches.push(found);
  }
  return matches.join(' UNION ALL ');
}
