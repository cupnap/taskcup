export const commentSearchBackfill = 'comment.search_audiences';

export const commentSubjectKeys = (person: string, project: string) =>
  `comment_subjects(${person}::uuid,${project}::uuid)`;

// Resolve the viewer's subject keys in the same statement as the read.
// The input relation supplies each candidate project once.
export const commentAudienceCte = (person: string, projects: string, name = 'comment_audience') =>
  `${name} AS MATERIALIZED (
    SELECT candidate.project_id,${commentSubjectKeys(person,'candidate.project_id')} AS keys FROM (${projects}) candidate
  )`;

export const commentProjectKeys = (project: string, audience = 'comment_audience') =>
  `(SELECT keys FROM ${audience} WHERE project_id=${project})`;

export function commentRestrictionSet(person: string, projects?: string) {
  if (!projects) return `comment_restrictions(${person}::uuid)`;
  return `(SELECT p.project_id,selected.restriction FROM (${projects}) p
    CROSS JOIN LATERAL unnest(${commentSubjectKeys(person,'p.project_id')}) AS selected(restriction))`;
}

export const commentKey = (kind: string, target: string) => `(${kind} || ':' || coalesce(${target},''))`;

export const missingCommentGroup = (kind: string, target: string) =>
  `(${kind}='group' AND (${target} IN (SELECT id::text FROM permission_groups)) IS NOT TRUE)`;

export const effectiveCommentKey = (kind:string,target:string) =>
  `CASE WHEN ${missingCommentGroup(kind,target)} THEN 'orphaned-group:' ELSE ${commentKey(kind,target)} END`;

const audienceAllows = (kind:string,target:string,keys:string) => `CASE WHEN ${kind}='public' THEN true
    ELSE (${effectiveCommentKey(kind,target)}=ANY((${keys})::text[])) IS TRUE END`;

export const commentAudienceSql = (alias:string,keys:string,prefix = '') =>
  audienceAllows(`${alias}.${prefix}visibility_kind`,`${alias}.${prefix}visibility_target`,keys);

export const commentEventSnapshotSql = (snapshot: string, keys: string) =>
  `(${snapshot} IS NULL OR ${audienceAllows(`(${snapshot}->>'kind')`,`(${snapshot}->>'target')`,keys)})`;

// Callers also apply their issue read scope. Deleted events may only disclose the ID to their audience.
// Point readers can keep the live-comment lookup anchored to the event's comment ID.
export function commentEventAudienceSql(issue: string, comment: string, snapshot: string, deleted: string, keys: string,
  pointLookup = false) {
  return `(${commentEventSnapshotSql(snapshot,keys)} AND CASE WHEN ${deleted} THEN NOT EXISTS (
      SELECT FROM comment_activity_audiences event_audience
      WHERE event_audience.kind='deleted' AND event_audience.comment_id=${comment} AND event_audience.issue_id=${issue}
        AND ${commentAudienceSql('event_audience',keys)} IS NOT TRUE
    ) ELSE EXISTS (SELECT FROM issue_comments live_comment WHERE live_comment.id=${comment} AND live_comment.issue_id=${issue}
      AND ${commentAudienceSql('live_comment',keys)}${pointLookup ? ' OFFSET 0' : ''}) END)`;
}

// Point lookups can resolve one issue's current project without a batch relation.
export const commentIssueAudience = (person: string, issue: string) =>
  commentAudienceCte(person,`SELECT project_id FROM issues WHERE id=${issue}`);

export const commentIssueKeys = (person: string, issue: string) =>
  `(WITH ${commentIssueAudience(person,issue)} SELECT keys FROM comment_audience)`;
