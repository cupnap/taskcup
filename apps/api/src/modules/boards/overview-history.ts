import { countedSprints } from '../query';

// Subtask marks recorded at sprint entry are available even during the project backfill.
// Probe the partial index by sprint so stale statistics cannot turn these lookups into
// repeated scans of all open history.
export const activeSubtaskHistory = `SELECT h.issue_id FROM board_sprints s
  CROSS JOIN LATERAL (
    SELECT h.issue_id FROM board_sprint_history h
    WHERE h.sprint_id=s.id AND h.left_at IS NULL AND h.subtask
    OFFSET 0
  ) h
  WHERE s.status='active' AND s.deleted_at IS NULL`;

// Open subtask entries of the active sprints that hold the counted parents of
// each project. Sprint ownership is independent of issue placement on a
// composed board, so the sprints come from the issue projects' subtotals.
export function overviewSubtaskHistory(projects: string) {
  return `SELECT h.issue_id FROM (${countedSprints(projects, "s.status='active' AND s.deleted_at IS NULL")}) member
    CROSS JOIN LATERAL (
      SELECT h.issue_id FROM board_sprint_history h
      WHERE h.overview_project_id=member.project_id AND h.overview_project_id IS NOT NULL
        AND h.sprint_id=member.id AND h.left_at IS NULL
      OFFSET 0
    ) h`;
}
