import {AsyncLocalStorage} from 'node:async_hooks';
import type {PoolClient} from 'pg';

type Query = Pick<PoolClient, 'query'>;
type Scope = {projectId?: string; issueId?: string};
type Inputs = Record<'directGroups' | 'effectiveGroups' | 'sourceGroups' | 'schemes' | 'levels', string[]>;

class PermissionReads {
  readonly users = new Set<string>();
  readonly projects = new Set<string>();
  readonly issues = new Set<string>();
  readonly groups = new Set<string>();
  unscoped = false;

  constructor(readonly client: Query) {}

  merge(reads: PermissionReads) {
    for (const key of ['users', 'projects', 'issues', 'groups'] as const)
      for (const id of reads[key]) this[key].add(id);
    this.unscoped ||= reads.unscoped;
  }
}

const activeReads = new AsyncLocalStorage<PermissionReads>();

function permissionReads(client: Query) {
  const reads = activeReads.getStore();
  if (reads?.client === client) return reads;
}

export async function capturePermissionReads<T>(client: Query, work: () => Promise<T>) {
  const reads = new PermissionReads(client);
  const value = await activeReads.run(reads, work);
  return {value, reads};
}

export function reusePermissionReads(client: Query, reads: PermissionReads) {
  permissionReads(client)?.merge(reads);
}

export function trackPermissionPeople(client: Query, scope: Scope, users: readonly string[]) {
  const reads = permissionReads(client);
  if (!reads) return;
  if (scope.projectId) reads.projects.add(scope.projectId.toLowerCase());
  if (scope.issueId) reads.issues.add(scope.issueId.toLowerCase());
  for (const id of users) reads.users.add(id.toLowerCase());
}

export function trackPermissionGroups(client: Query, sourceGroups: readonly string[]) {
  const reads = permissionReads(client);
  if (reads) for (const id of sourceGroups) reads.groups.add(id.toLowerCase());
}

export function trackUnscopedPermissions(client: Query) {
  const reads = permissionReads(client);
  if (reads) reads.unscoped = true;
}

type Change = {kind: string; subject: string; target: string};

export async function permissionChangeMatcher(client: Query, reads: PermissionReads) {
  if (reads.unscoped) return;
  // Resolve the dependencies before the commit fence. A concurrent change in
  // a dependency (membership, nesting, issue level or project scheme) will
  // itself appear in the delta, even if it changes the resulting sets below.
  const {rows: [inputs]} = await client.query<Inputs>(`
    WITH direct AS MATERIALIZED (
      SELECT DISTINCT m.group_id FROM unnest($1::uuid[]) person(id)
      CROSS JOIN LATERAL (
        SELECT group_id FROM permission_group_members WHERE user_id=person.id OFFSET 0
      ) m
    )
    SELECT ARRAY(SELECT group_id FROM direct) AS "directGroups",
      ARRAY(SELECT group_id FROM direct UNION SELECT parent_id FROM direct
        JOIN directory_sync_group_closure c ON c.child_id=direct.group_id) AS "effectiveGroups",
      ARRAY(SELECT unnest($2::uuid[]) UNION SELECT child_id FROM directory_sync_group_closure
        WHERE parent_id=ANY($2::uuid[])) AS "sourceGroups",
      ARRAY(SELECT p.permission_scheme_id FROM unnest($3::uuid[]) project(id)
        CROSS JOIN LATERAL (SELECT permission_scheme_id FROM projects WHERE id=project.id LIMIT 1) p) AS schemes,
      ARRAY(SELECT i.security_level_id FROM unnest($4::uuid[]) issue(id)
        CROSS JOIN LATERAL (SELECT security_level_id FROM issues WHERE id=issue.id LIMIT 1) i
        WHERE i.security_level_id IS NOT NULL) AS levels`,
  [[...reads.users], [...reads.groups], [...reads.projects], [...reads.issues]]);
  const sourceGroups = new Set(inputs!.sourceGroups);
  const direct = new Set(inputs!.directGroups);
  const effective = new Set(inputs!.effectiveGroups);
  const schemes = new Set(inputs!.schemes);
  const levels = new Set(inputs!.levels);
  return ({kind, subject, target}: Change) => {
    switch (kind) {
      case 'person': return reads.users.has(subject);
      case 'membership': return reads.users.has(subject) || sourceGroups.has(target);
      case 'inheritance': return direct.has(subject) || reads.groups.has(target);
      case 'group': return effective.has(subject);
      case 'project-person': return reads.projects.has(subject) && reads.users.has(target);
      case 'project-group': return reads.projects.has(subject) && effective.has(target);
      case 'project': return reads.projects.has(subject);
      case 'scheme': return schemes.has(subject);
      case 'level': return levels.has(subject);
      case 'issue': return reads.issues.has(subject);
      default: return true;
    }
  };
}
