import {readableFilterSharing} from '../query';
import type {AccessService} from '../../core';
import type {Actor} from '@taskcup/shared';

export type Fragment = {sql:string;values:readonly unknown[]};
export type Bind = (value: unknown) => string;
export type LinkScope = 'issues'|'links'|'set'|'none';

export function rebind({sql,values}: Fragment, bind: Bind) {
  const positions = values.map(bind);
  return sql.replace(/\$(\d+)/g, (_parameter, index: string) => positions[Number(index) - 1]!);
}

export function readByProject(scope: Fragment, projects?: ReadonlySet<string>): Fragment {
  if (!projects?.size) return scope;
  // Give each probe a single project key so a wide plan cannot read an
  // unrelated project's index entries and discard them with a filter.
  return {
    sql: `SELECT scoped.* FROM unnest($${scope.values.length+1}::uuid[]) project(id)
      CROSS JOIN LATERAL (
        SELECT i.* FROM (${scope.sql}) i WHERE i.project_id=project.id OFFSET 0
      ) scoped`,
    values:[...scope.values,[...projects]],
  };
}

// Each project's live rows through a key on that project: the live check is
// not an index predicate, so a near-empty estimate for the partial live-issue
// indexes cannot turn every probe into a scan of the whole index.
export function projectRows(range: Fragment, projects: ReadonlySet<string>): Fragment {
  return {
    sql: `SELECT ranged.* FROM unnest($${range.values.length+1}::uuid[]) p(id)
      CROSS JOIN LATERAL (SELECT i.* FROM (${range.sql}) i WHERE i.project_id=p.id OFFSET 0) ranged`,
    values:[...range.values,[...projects]],
  };
}

export function overridden(path: string, type: string, original: string) {
  const value = 'd.patch' + path;
  return `CASE WHEN ${value} IS NULL THEN ${original} ELSE (${value}#>>'{}')::${type} END`;
}

export const summaryFields = 'i.id,i.project_id,i.status_id,i.type_id,i.parent_id,i.board_sprint_id,i.target_start,i.target_end,i.start_date,i.due_date';
export const scenarioDrafts = (scenario:string) =>
  `drafts AS MATERIALIZED (SELECT issue_id,patch FROM plan_drafts WHERE scenario_id=${scenario})`;
export function scopedLinks(scope:LinkScope, after?:string) {
  if (scope === 'none') return 'FROM (SELECT NULL::uuid AS id,NULL::uuid AS source_id,NULL::uuid AS target_id WHERE false) l';
  if (scope === 'issues') return `FROM visible_endpoints source
    CROSS JOIN LATERAL (
      SELECT id,source_id,target_id FROM issue_links WHERE kind='blocks' AND source_id=source.id
        ${after ? 'AND id>'+after : ''} OFFSET 0
    ) l WHERE l.target_id IN (SELECT id FROM visible_endpoints)`;
  if (scope === 'links') return `FROM issue_links l WHERE l.kind='blocks'
    AND EXISTS (SELECT FROM visible_endpoints WHERE id=l.source_id OFFSET 0)
    AND EXISTS (SELECT FROM visible_endpoints WHERE id=l.target_id OFFSET 0)`;
  return `FROM issue_links l
    JOIN visible_endpoints source ON source.id=l.source_id
    JOIN visible_endpoints target ON target.id=l.target_id
    WHERE l.kind='blocks'`;
}
export const planSortColumns = {
  key:'project.key',title:'i.title',status:'s.name',targetStart:targetDate('start'),targetEnd:targetDate('end'),
  estimate:overridden("->'storyPoints'",'float8','i.story_points'),
} as const;
export const incompleteStatus = "i.status_id NOT IN (SELECT id FROM issue_statuses WHERE category='done')";

// Keep version membership driven by the plan's issue IDs, even when
// the aggregate joins to the dated versions with a hash join.
function fixVersionMembers(issue:string) {
  return `CROSS JOIN LATERAL (
    SELECT issue_id,project_id,version_id FROM release_issue_versions
    WHERE issue_id=${issue}.id AND field='fixVersions' OFFSET 0
  ) rv`;
}

// One index probe per distinct sprint of a project, on the live-issue
// (project_id, board_sprint_id) index.
export const sprintAfter = (project:string, after?:string) => `SELECT board_sprint_id FROM issues
  WHERE project_id=${project} AND board_sprint_id IS NOT NULL ${after ? 'AND board_sprint_id>' + after : ''}
    AND deleted_at IS NULL AND archived_at IS NULL
  ORDER BY project_id,board_sprint_id LIMIT 1`;

// Filter rows are already read with the viewer's own visibility. Collect the
// matched IDs once and read each issue by key: a semi-join against the filter
// can rescan it for every issue in the instance when statistics are stale.
export function filteredIssues(
  visible:Fragment, projects:ReadonlySet<string>, filters:readonly ((bind:Bind) => string)[], bind:Bind, ids?:readonly string[],
) {
  const candidates = [
    projects.size ? `SELECT v.id FROM (${visible.sql}) v WHERE v.project_id=ANY(${bind([...projects])}::uuid[])
      ${ids ? `AND v.id=ANY(${bind(ids)}::uuid[])` : ''}` : '',
    ...filters.map(rows => `SELECT matched.id FROM (${rows(bind)}) matched`),
  ].filter(Boolean);
  return `(SELECT live.* FROM (${candidates.join(' UNION ')}) candidate
    CROSS JOIN LATERAL (SELECT * FROM issues WHERE id=candidate.id OFFSET 0) live)`;
}

function targetDate(side: 'start'|'end') {
  return overridden(" #> '{targetDates," + side + "}'",'date','i.target_' + side);
}
export const targetStart = targetDate('start');
export const targetEnd = targetDate('end');
export const effectiveParent = overridden("->'parentId'",'uuid','i.parent_id');
export const effectiveSprint = overridden("->'sprintId'",'uuid','i.board_sprint_id');
export const ownStart = `coalesce(${targetStart},i.start_date,sprint.start_date,rv.start_date)`;
export const ownEnd = `coalesce(${targetEnd},i.due_date,sprint.end_date,rv.release_date)`;
export const sprintOutside = `(coalesce(${targetStart},i.start_date)<sprint.start_date
  OR coalesce(${targetEnd},i.due_date)>sprint.end_date)`;

export const sprintParents = (items:string) => `sprint_parents AS MATERIALIZED (
    SELECT i.id,${effectiveSprint} AS board_sprint_id FROM ${items} i
    LEFT JOIN drafts d ON d.issue_id=i.id
    WHERE i.board_sprint_id IS NOT NULL OR d.patch?'sprintId'
  )`;

export const scheduleReleases = (releaseItems:string,includeReleaseNames:boolean) => `members AS (
        SELECT rv.issue_id,rv.project_id,rv.version_id FROM ${releaseItems} i ${fixVersionMembers('i')}
        WHERE rv.issue_id NOT IN (SELECT issue_id FROM drafts WHERE patch?'fixVersions')
        UNION ALL
        SELECT i.id,i.project_id,value::uuid FROM ${releaseItems} i
        JOIN drafts d ON d.issue_id=i.id CROSS JOIN LATERAL
          jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.patch->'fixVersions')='array' THEN d.patch->'fixVersions' ELSE '[]'::jsonb END)
        WHERE d.patch?'fixVersions'
      ),
      issue_releases AS MATERIALIZED (
        SELECT m.issue_id,min(v.start_date) FILTER (WHERE NOT v.archived) AS start_date,
          min(v.release_date) FILTER (WHERE NOT v.archived) AS release_date
          ${includeReleaseNames ? ",jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'date',v.release_date::text,'released',v.released) ORDER BY v.position,v.id) AS names" : ''}
        FROM members m JOIN release_versions v ON v.id=m.version_id AND v.project_id=m.project_id GROUP BY m.issue_id
      )`;

export const sprintJoins = `LEFT JOIN drafts d ON d.issue_id=i.id
    LEFT JOIN sprint_parents parent_row ON parent_row.id=${effectiveParent}
      AND i.type_id IN (SELECT id FROM issue_types WHERE subtask)
    LEFT JOIN readable_sprints sprint ON sprint.id=coalesce(${effectiveSprint},parent_row.board_sprint_id)`;
export const scheduleJoins = `${sprintJoins}
    LEFT JOIN issue_releases rv ON rv.issue_id=i.id`;

export function readableSprints(access:AccessService, actor:Actor, bind:Bind, items:string, streamed?:{projects:string;scenario:string}) {
  const sprintGrants = rebind(access.projectListScope(actor,'board.view'),bind);
  const filters = readableFilterSharing(access,actor,'f');
  const filterPredicate = rebind({sql:filters.predicate,values:filters.values},bind);
  // A broad direct-project plan can find its distinct sprints by skipping
  // between indexed sprint IDs, including sprints owned by other projects.
  // Extra candidates only widen the date lookup; readability still applies.
  const references = streamed ? `WITH RECURSIVE project_sprints(project_id,sprint_id) AS (
        SELECT p.id,head.board_sprint_id FROM unnest(${streamed.projects}::uuid[]) p(id)
        CROSS JOIN LATERAL (${sprintAfter('p.id')}) head
        UNION ALL
        SELECT s.project_id,step.board_sprint_id FROM project_sprints s
        CROSS JOIN LATERAL (${sprintAfter('s.project_id','s.sprint_id')}) step
      )
      SELECT sprint_id FROM project_sprints
      UNION
      SELECT sprint_id FROM plan_draft_creates WHERE scenario_id=${streamed.scenario} AND sprint_id IS NOT NULL
      UNION
      SELECT (patch->>'sprintId')::uuid FROM drafts WHERE patch->>'sprintId' IS NOT NULL`
    : `SELECT board_sprint_id FROM ${items} WHERE board_sprint_id IS NOT NULL
      UNION
      SELECT (d.patch->>'sprintId')::uuid AS id FROM drafts d
      JOIN ${items} issue ON issue.id=d.issue_id WHERE d.patch->>'sprintId' IS NOT NULL`;
  return `sprint_references(id) AS MATERIALIZED (
    ${references}
  ),
  sprint_candidates AS MATERIALIZED (
    SELECT s.id,s.project_id,s.board_id,s.name,s.start_date,s.end_date,s.status
    FROM sprint_references r JOIN board_sprints s ON s.id=r.id WHERE s.deleted_at IS NULL
  ),
  sprint_projects AS MATERIALIZED (
    SELECT id FROM (${sprintGrants}) allowed WHERE id IN (SELECT DISTINCT project_id FROM sprint_candidates)
  ),
  sprint_boards AS MATERIALIZED (
    SELECT b.id FROM boards b WHERE b.id IN (SELECT DISTINCT board_id FROM sprint_candidates)
      AND (b.filter_id IS NULL OR b.filter_id IN (SELECT f.id FROM query_saved_filters f WHERE ${filterPredicate}))
  ),
  readable_sprints AS MATERIALIZED (
    SELECT s.* FROM sprint_candidates s JOIN sprint_projects p ON p.id=s.project_id JOIN sprint_boards b ON b.id=s.board_id
  )`;
}

export function schedules(access: AccessService, actor: Actor, bind: Bind, items: string, includeReleaseNames: boolean) {
  const releaseItems = includeReleaseNames ? items : 'fallback_release_issues';
  const sprints = readableSprints(access,actor,bind,items);
  const releaseFallback = includeReleaseNames ? '' : `, fallback_release_issues AS MATERIALIZED (
    SELECT i.id,i.project_id FROM ${items} i ${sprintJoins}
    WHERE coalesce(${targetStart},i.start_date,sprint.start_date) IS NULL
       OR coalesce(${targetEnd},i.due_date,sprint.end_date) IS NULL
  )`;
  return `${sprintParents(items)},${sprints}${releaseFallback},${scheduleReleases(releaseItems,includeReleaseNames)}`;
}
