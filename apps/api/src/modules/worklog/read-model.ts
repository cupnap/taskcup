import {backfillReady, backfillTailSql} from '../../core';
export {entryProjectsBackfill, worklogEntryProject, worklogEntryProjectJoin} from '../../core/worklog-read-sql';

export const issueTotalsBackfill = 'worklog.issue_totals';

export const worklogIssueTotalsReady = () => backfillReady(issueTotalsBackfill);

export function worklogTimeColumns(ready: boolean, issue = 'i') {
  if (ready) return {
    original: issue + '.worklog_original',
    remaining: issue + '.worklog_remaining',
    spent: issue + '.worklog_spent',
    ratio: issue + '.worklog_ratio',
  };
  const initialized = issue + '.worklog_spent_initialized';
  return {
    original: `(CASE WHEN ${initialized} THEN ${issue}.worklog_original ELSE worklog_e.original_seconds END)`,
    remaining: `(CASE WHEN ${initialized} THEN ${issue}.worklog_remaining ELSE worklog_e.remaining_seconds END)`,
    spent: `(CASE WHEN ${initialized} THEN ${issue}.worklog_spent ELSE worklog_s.spent_seconds END)`,
    ratio: `(CASE WHEN ${initialized} THEN ${issue}.worklog_ratio
             ELSE coalesce(worklog_s.spent_seconds,0)*100/nullif(worklog_e.original_seconds,0) END)`,
  };
}

export function worklogTimeJoins(ready: boolean, issue = 'i', page = false, fallback?: {
  candidates?: string;
  estimatesRequired?: boolean;
}) {
  if (ready) return '';
  if (fallback?.estimatesRequired) {
    // Work ratio requires a nonzero estimate. Group just that set once and
    // expose its estimates and spend without a second join to the estimates.
    return `LEFT JOIN (
      SELECT e.issue_id,e.original_seconds,e.remaining_seconds,sum(w.seconds) AS spent_seconds
      FROM worklog_estimates e LEFT JOIN worklog_entries w ON w.issue_id=e.issue_id
      WHERE e.original_seconds<>0 AND ${backfillTailSql(issueTotalsBackfill, 'e.issue_id')}
        ${fallback.candidates ? 'AND e.issue_id IN (SELECT id FROM (' + fallback.candidates + ') candidate WHERE NOT worklog_spent_initialized)' : ''}
      GROUP BY e.issue_id
    ) worklog_e ON worklog_e.issue_id=${issue}.id AND NOT ${issue}.worklog_spent_initialized
    LEFT JOIN LATERAL (SELECT worklog_e.spent_seconds) worklog_s ON true`;
  }
  // Pages have a bounded set of issue IDs. Whole-set queries group the logs once.
  const spent = page
    ? `LEFT JOIN LATERAL (
         SELECT sum(seconds) AS spent_seconds FROM worklog_entries WHERE issue_id=${issue}.id
       ) worklog_s ON true`
    : `LEFT JOIN (
         SELECT issue_id,sum(seconds) AS spent_seconds FROM worklog_entries
         WHERE ${backfillTailSql(issueTotalsBackfill, 'issue_id')}
           ${fallback?.candidates ? 'AND issue_id IN (SELECT id FROM (' + fallback.candidates + ') candidate WHERE NOT worklog_spent_initialized)' : ''}
         GROUP BY issue_id
       ) worklog_s ON worklog_s.issue_id=${issue}.id AND NOT ${issue}.worklog_spent_initialized`;
  return `LEFT JOIN worklog_estimates worklog_e ON worklog_e.issue_id=${issue}.id AND NOT ${issue}.worklog_spent_initialized ${spent}`;
}
