import type {Actor} from '@taskcup/shared';
import {readByProject, type Bind, type Fragment} from './work-sql';

export type WorkScope = Fragment & {
  oneProject?:boolean;draftProjects?:ReadonlySet<string>;scenarioVersion?:number;
  directProjects?:ReadonlySet<string>;batch?:Fragment;endpointLookup?:() => Fragment;
  mayHideEndpoints?:boolean;participantScan?:Fragment;projectRange?:Fragment;
};
export type ProjectScan = 'participants' | 'range';
export type WorkVisibility = {
  read:(heap:boolean,scan?:ProjectScan) => Fragment;
  complete?:boolean;restricted?:boolean;
};
export type ProjectIssueGrant = {id:string;project_wide:boolean;author:boolean;assignee:boolean;security_levels:string[]};

export function directVisibility(actor:Actor, projects:ReadonlySet<string>, grants:ProjectIssueGrant[]):WorkVisibility {
  const wide = grants.filter(grant => grant.project_wide).map(({id}) => id);
  const own = grants.filter(grant => !grant.project_wide && grant.author).map(({id}) => id);
  const assigned = grants.filter(grant => !grant.project_wide && grant.assignee).map(({id}) => id);
  const both = own.filter(id => assigned.includes(id));
  const denied = grants.flatMap(({security_levels}) => security_levels);
  const projectWide = wide.length === projects.size;
  if (!wide.length && !own.length && !assigned.length)
    return {read:() => ({sql:'SELECT i.* FROM issues i WHERE FALSE',values:[]})};
  return {complete:projectWide && !denied.length,restricted:!projectWide,read:(heap,scan) => {
    const values:unknown[] = [];
    const bind:Bind = value => '$' + values.push(value);
    const live = 'i.deleted_at IS NULL AND i.archived_at IS NULL';
    const security = denied.length
      ? ' AND (i.security_level_id IS NULL OR i.security_level_id<>ALL(' + bind(denied) + '::uuid[]))' : '';
    if (projectWide) return {sql:`SELECT i.* FROM issues i WHERE ${heap || scan === 'range' ? 'CASE WHEN ' + live + ' THEN true ELSE false END' : live}${security}`,values};

    const user = own.length || assigned.length ? bind(actor.id) : '';
    const groups = [
      {projects:wide,match:''},
      {projects:own,match:` AND i.author_id=${user}`},
      {projects:assigned,match:` AND i.assignee_id=${user}` +
        (both.length ? ` AND (i.author_id IS DISTINCT FROM ${user} OR i.project_id<>ALL(${bind(both)}::uuid[]))` : ''),
        // The assignee index includes archived issues. Stale null estimates
        // otherwise favor scanning an entire project's live-only index.
        indexFilter:'i.deleted_at IS NULL AND CASE WHEN i.archived_at IS NULL THEN true ELSE false END',
      },
    ].filter(group => group.projects.length).map(({projects,match,indexFilter}) => ({
      keys:bind(projects) + '::uuid[]',match,indexFilter,
    }));
    if (heap) {
      // The endpoint is a primary-key lookup. Its grants are filters on that row.
      const branches = groups.map(({keys,match}) => `(i.project_id=ANY(${keys})${match})`);
      return {sql:`SELECT i.* FROM issues i WHERE CASE WHEN ${live}${security}
        AND (${branches.join(' OR ')}) THEN true ELSE false END`,values};
    }
    // Exact project equality lets the compound reporter and assignee
    // indexes constrain both keys even when issue statistics are stale.
    const branches = groups.map(({keys,match,indexFilter}) => {
      if (scan === 'range') {
        // The enclosing range supplies exactly one project. Test membership on
        // that key, leaving the ordered issue index with a single equality.
        const liveFilter = match ? indexFilter ?? live : 'CASE WHEN ' + live + ' THEN true ELSE false END';
        return `SELECT i.* FROM issues i WHERE p.id=ANY(${keys}) AND i.project_id=p.id${match} AND ${liveFilter}${security}`;
      }
      return scan === 'participants' && match ? `
      SELECT permitted.* FROM unnest(${keys}) project(id) CROSS JOIN LATERAL (
        SELECT i.* FROM issues i WHERE i.project_id=project.id${match} AND ${indexFilter ?? live}${security} OFFSET 0
      ) permitted` : `SELECT i.* FROM issues i WHERE i.project_id=ANY(${keys})${match} AND ${live}${security}`;
    });
    return {sql:branches.join(' UNION ALL '),values};
  }};
}

export function candidateScan(scope:WorkScope) {
  return (!scope.draftProjects && scope.participantScan) || readByProject(scope,scope.directProjects);
}
