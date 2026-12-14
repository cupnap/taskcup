import type {PoolClient} from 'pg';
import {backfillReady} from '../../core';
import {dependencyProjects} from './dependency-index';
import type {LinkScope} from './work-sql';
import type {WorkScope} from './work-visibility';

const indexedPlanSize = 4096;
// Large link-free project summaries can stream the scoped rows instead of
// holding them in an intermediate relation.
const heldPlanSize = 32_768;
export type PlanShape = {links:LinkScope;held:boolean;largeProjectScope?:boolean};

export async function planShape(client:PoolClient,scope:WorkScope):Promise<PlanShape> {
  if (scope.directProjects) {
    if (!scope.directProjects.size) return {links:'none',held:true};
    // Count estimates come from the project counters. One indexed existence
    // check lets link-free large plans stream the project rows.
    const linkSample = backfillReady(dependencyProjects)
      ? `SELECT id FROM issue_links WHERE kind='blocks' AND plan_source_project_id=ANY($1::uuid[])
         ORDER BY plan_source_project_id,id LIMIT 1`
      : "SELECT id FROM issue_links WHERE kind='blocks' ORDER BY id LIMIT 1";
    const {rows:[size]} = await client.query<{held:boolean;large:boolean;links:boolean}>(
      `SELECT count<=${heldPlanSize} AS held,count>${indexedPlanSize} AS large,
        EXISTS (SELECT FROM (${linkSample}) sample) AS links
        FROM (SELECT coalesce(sum(last_number),0) AS count FROM issue_counters
          WHERE project_id=ANY($1::uuid[])) sizes`,[[...scope.directProjects]]);
    return {links:size!.links ? 'issues' : 'none',held:size!.held || size!.links,largeProjectScope:size!.large};
  }
  // Bound both probes even after a bulk import. Drive the join from the
  // smaller side when it fits in a batch; broad, dense scope uses a set join.
  // Count candidates as a set: with pre-import estimates a nested loop can
  // rescan a source for every candidate.
  await client.query('SET LOCAL enable_nestloop=off');
  // Issue numbers only grow, so the project counters bound a project plan
  // without reading it; a filter plan is always matched once and held.
  const projects = scope.directProjects ? [...scope.directProjects] : null;
  const {rows:[size]} = await client.query<{issues:boolean;bounded:boolean;links:number|null}>(
    `SELECT count<=${indexedPlanSize} AS issues,
      $${scope.values.length+1}::uuid[] IS NULL OR (SELECT coalesce(sum(last_number),0) FROM issue_counters
        WHERE project_id=ANY($${scope.values.length+1}::uuid[]))<=${heldPlanSize} AS bounded,
      CASE WHEN count>${indexedPlanSize} THEN (
        SELECT count(*)::int FROM (
          SELECT id FROM issue_links WHERE kind='blocks' LIMIT ${indexedPlanSize+1}
        ) links
      ) END AS links
    FROM (SELECT count(*) FROM (SELECT id FROM (${scope.sql}) scoped LIMIT ${indexedPlanSize+1}) issues) sizes`,
    [...scope.values,projects],
  );
  await client.query('SET LOCAL enable_nestloop=DEFAULT');
  if (size!.issues) return {links:'issues',held:true};
  const held = size!.bounded;
  if (!size!.links) return {links:'none',held};
  return {links:size!.links <= indexedPlanSize && !held ? 'links' : 'set',held};
}
