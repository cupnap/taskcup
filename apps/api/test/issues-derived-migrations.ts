import type { Pool } from 'pg';

export const derivedMigrations = [
  '1552_issues_derived_columns.sql', '1553_issues_checklist_progress_concurrent.sql',
  '1554_issues_checklist_due_concurrent.sql', '1555_issues_checklist_backfill.sql',
  '1556_issues_checklist_due_dates.sql', '1557_issues_checklist_due_dates_concurrent.sql',
  '1558_issues_checklist_due_dates_backfill.sql', '1559_issues_safe_legacy_search.sql',
];

// Returns the database to the state before migrations 1552-1555, keeping all data they did not add.
export async function revertDerivedColumns(pool: Pick<Pool, 'query'>) {
  await pool.query(`BEGIN;
    DROP INDEX issues_by_checklist_progress, issues_by_checklist_due, issues_by_checklist_due_dates;
    ALTER TABLE issues DROP COLUMN checklist_progress, DROP COLUMN checklist_due, DROP COLUMN checklist_due_dates, DROP COLUMN unchecked_mentions;
    ALTER TABLE issue_comments DROP COLUMN unchecked_mentions;
    DROP FUNCTION refresh_issue_checklist_summary(uuid[]);
    DELETE FROM core_backfills WHERE name IN ('issues.checklist_summary','issues.legacy_issue_search','issues.legacy_comment_search');
    DELETE FROM taskcup_migrations WHERE name IN (${derivedMigrations.map((name) => "'" + name + "'").join(',')});
    COMMIT;`);
}
