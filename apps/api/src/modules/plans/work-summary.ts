import type {Actor, PlanWorkSummary} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {backfillReady, type AccessService} from '../../core';
import {dependencyProjects} from './dependency-index';
import type {SummaryIssue} from './work-schedules';
import type {PlanShape} from './work-shape';
import {
  readableSprints, scenarioDrafts, scheduleReleases, scopedLinks, sprintJoins, sprintOutside, sprintParents, summaryFields,
  effectiveParent, targetEnd, targetStart, type Bind, type Fragment,
} from './work-sql';
import type {WorkScope} from './work-visibility';

type SummaryTotals = Omit<PlanWorkSummary,'parentDateConflicts'> & {day:string};

export async function summarySchedules(
  client:PoolClient,access:AccessService,actor:Actor,scenario:string,scope:WorkScope,scoped:Fragment,projects:ReadonlySet<string>,
  {links:linksInScope,held,largeProjectScope}:PlanShape,
) {
  const {rows:datedProjects} = await client.query<{project_id:string}>(
    `SELECT DISTINCT project_id FROM release_versions WHERE project_id=ANY($1::uuid[]) AND NOT archived
      AND (start_date IS NOT NULL OR release_date IS NOT NULL)`,[[...projects]]);
  const heldScope = held || linksInScope === 'set';
  const values = [...scoped.values];
  const bind:Bind = value => '$' + values.push(value);
  const drafts = scenarioDrafts(bind(scenario));
  const sprints = readableSprints(access,actor,bind,'scoped',
    heldScope ? undefined : {projects:bind([...projects]),scenario:bind(scenario)});
  const releases = datedProjects.length ? `
      fallback_release_issues AS MATERIALIZED (
        SELECT id,project_id FROM own_dates WHERE (start IS NULL OR finish IS NULL)
          AND project_id=ANY(${bind(datedProjects.map(row => row.project_id))}::uuid[])
      ),
      ${scheduleReleases('fallback_release_issues',false)}` : `
      issue_releases AS (SELECT NULL::uuid AS issue_id,NULL::date AS start_date,NULL::date AS release_date WHERE false)`;
  // A project-wide graph can be read in project index order instead of
  // probing for outgoing links on every issue. Both endpoints still join
  // to the current plan's visible, scheduled issues.
  const projectLinks = linksInScope === 'issues' && scope.directProjects && !scope.mayHideEndpoints && backfillReady(dependencyProjects);
  const links = projectLinks ? `FROM unnest(${bind([...projects])}::uuid[]) p(id)
      CROSS JOIN LATERAL (
        SELECT source_id,target_id FROM issue_links
        WHERE kind='blocks' AND plan_source_project_id=p.id ORDER BY id OFFSET 0
      ) l` : linksInScope === 'issues' ? `FROM visible_endpoints source
      CROSS JOIN LATERAL (
        SELECT source_id,target_id FROM issue_links WHERE kind='blocks' AND source_id=source.id OFFSET 0
      ) l` : scopedLinks(linksInScope);
  if (linksInScope !== 'issues' || largeProjectScope) await client.query('SET LOCAL enable_nestloop=off');
  // Resolve dates once for both the totals and the graph. Only descendants,
  // parents and links whose missing endpoint date can roll up need to leave SQL.
  // Collect the edges before dating them, and match their targets once in
  // the join to scheduled rows. A low estimate for the scheduled rows would
  // otherwise rebuild a lookup of every endpoint for each probe.
  const {rows} = await client.query<SummaryIssue & {baseline:SummaryTotals|null}>(
    `WITH scoped AS MATERIALIZED (SELECT ${summaryFields} FROM (${scoped.sql}) i),
      ${drafts},${sprints},${sprintParents('scoped')},
      own_dates AS MATERIALIZED (
        SELECT i.id,i.project_id,${effectiveParent} AS parent_id,coalesce(t.hierarchy_level,0) AS hierarchy_level,
          coalesce(s.category,'todo') AS status,
          coalesce(${targetStart},i.start_date,sprint.start_date) AS start,
          coalesce(${targetEnd},i.due_date,sprint.end_date) AS finish,${sprintOutside} AS outside
        FROM scoped i ${sprintJoins}
        LEFT JOIN issue_types t ON t.id=i.type_id LEFT JOIN issue_statuses s ON s.id=i.status_id
      ),${releases},
      scheduled AS MATERIALIZED (
        SELECT d.id,d.parent_id,d.hierarchy_level,d.status,d.outside,
          coalesce(d.start,v.start_date) AS start,coalesce(d.finish,v.release_date) AS finish
        FROM own_dates d LEFT JOIN issue_releases v ON v.issue_id=d.id
      ),
      visible_endpoints AS MATERIALIZED (SELECT id FROM scheduled),
      dated_links AS MATERIALIZED (
        SELECT source.id AS source_id,target.id AS target_id,source.finish,target.start
        FROM (SELECT l.source_id,l.target_id ${links} OFFSET 0) edge
        JOIN scheduled source ON source.id=edge.source_id JOIN scheduled target ON target.id=edge.target_id
      ),
      hierarchy AS MATERIALIZED (SELECT id,parent_id FROM scheduled WHERE parent_id IS NOT NULL),
      rollup_links AS MATERIALIZED (
        SELECT source_id,target_id FROM dated_links
        WHERE (finish IS NULL AND source_id IN (SELECT parent_id FROM hierarchy))
           OR (start IS NULL AND target_id IN (SELECT parent_id FROM hierarchy))
      ),
      related AS (
        SELECT id FROM hierarchy UNION SELECT parent_id FROM hierarchy
        UNION SELECT source_id FROM rollup_links UNION SELECT target_id FROM rollup_links
      ),
      outgoing AS (SELECT source_id,array_agg(target_id) AS targets FROM rollup_links GROUP BY source_id),
      baseline AS (
        SELECT count(*)::int AS total,count(*) FILTER (WHERE status='done')::int AS done,
          count(*) FILTER (WHERE finish>=start)::int AS scheduled,
          count(*) FILTER (WHERE status<>'done' AND finish<current_date)::int AS overdue,
          count(*) FILTER (WHERE outside)::int AS "sprintDateConflicts",
          (SELECT count(*)::int FROM dated_links WHERE finish>=start) AS "dependencyConflicts",current_date::text AS day
        FROM scheduled
      )
      SELECT NULL::jsonb AS baseline,i.id,i.parent_id AS "parentId",i.hierarchy_level AS "hierarchyLevel",
        i.status,i.start::text,i.finish::text AS "end",outgoing.targets AS links
      FROM related JOIN scheduled i USING(id) LEFT JOIN outgoing ON outgoing.source_id=i.id
      UNION ALL SELECT to_jsonb(baseline),NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM baseline`,values,
  );
  return {baseline:rows.find(row => row.baseline)!.baseline!,related:rows.filter(row => row.baseline === null)};
}
