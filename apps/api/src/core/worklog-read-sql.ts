import {activityVisible} from './activity-audience';
import {backfillReady} from './backfill-readiness';

export const entryProjectsBackfill = 'worklog.entry_projects';

export function worklogEntryProject(entry: string, issue = 'legacy_worklog_issue') {
  const column = entry + '.project_id';
  return backfillReady(entryProjectsBackfill) ? column : `coalesce(${column},${issue}.project_id)`;
}

export function worklogEntryProjectJoin(entry: string) {
  return backfillReady(entryProjectsBackfill) ? '' :
    `LEFT JOIN issues legacy_worklog_issue ON ${entry}.project_id IS NULL AND legacy_worklog_issue.id=${entry}.issue_id`;
}

// Editing permission does not confer membership in a worklog audience.
export function readableWorklog(restriction: string, actor: string, project: string) {
  return activityVisible(restriction,`permission_subjects(${actor},${project},false)`);
}
