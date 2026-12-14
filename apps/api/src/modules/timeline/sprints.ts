import type {Actor, TimelineQuery, TimelineRow, TimelineSnapshot} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {statusOf} from '../../core';
import {BoardConfig, retainedSprintMembership} from '../boards';

export type SprintAssignment = Pick<TimelineRow, 'sprintId' | 'sprintDates'>;
type SprintCandidate = Pick<TimelineRow, 'id' | 'sprintId' | 'hierarchyLevel'>;

export async function readableSprintBoards(config: BoardConfig, actor: Actor, projectId: string, client: PoolClient) {
  const {rows:boards} = await client.query<{id:string; filtered:boolean}>(
    "SELECT id,filter_id IS NOT NULL AS filtered FROM boards WHERE project_id=$1 AND kind='scrum'", [projectId]);
  const readable: string[] = [];
  for (const board of boards) {
    try {
      // The caller already checked board.view for the project of unfiltered boards.
      if (board.filtered) await config.readable(actor, board.id, client);
      readable.push(board.id);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
    }
  }
  return readable;
}

export async function sprintAssignments(
  client: PoolClient, projectId: string, boards: string[], candidates: Iterable<SprintCandidate>,
) {
  if (!boards.length) return new Map<string, SprintAssignment>();
  const leaves = [...candidates].filter(({hierarchyLevel}) => hierarchyLevel === 0);
  if (!leaves.length) return new Map<string, SprintAssignment>();
  // Probe the matching sprint by ID. Stale sprint statistics can otherwise
  // put the entire archive on the outer side of the per-issue history join.
  const {rows} = await client.query<SprintAssignment & {id: string}>(`
    SELECT candidate.id,s.id AS "sprintId",
      CASE WHEN s.start_date IS NOT NULL AND s.end_date IS NOT NULL
        THEN jsonb_build_object('startDate',s.start_date,'endDate',s.end_date) END AS "sprintDates"
    FROM unnest($2::uuid[],$3::uuid[]) AS candidate(id,assigned_sprint)
    LEFT JOIN LATERAL (
      SELECT h.sprint_id FROM board_sprint_history h
      WHERE candidate.assigned_sprint IS NULL AND h.issue_id=candidate.id AND h.project_id=$1
        AND ${retainedSprintMembership} AND EXISTS (
          SELECT FROM board_sprints sprint
          WHERE sprint.id=h.sprint_id AND sprint.board_id=ANY($4::uuid[]) AND sprint.deleted_at IS NULL
        )
      ORDER BY h.entered_at DESC,h.id DESC LIMIT 1
    ) history ON true
    JOIN LATERAL (
      SELECT id,start_date,end_date FROM board_sprints
      WHERE id=coalesce(candidate.assigned_sprint,history.sprint_id)
        AND board_id=ANY($4::uuid[]) AND deleted_at IS NULL LIMIT 1
    ) s ON true`,
  [projectId, leaves.map(row => row.id), leaves.map(row => row.sprintId), boards]);
  return new Map(rows.map(({id,...assignment}) => [id,assignment]));
}

export async function sprintLanes(client: PoolClient, projectId: string, boards: string[], {from,to}: TimelineQuery) {
  if (!boards.length) return [];
  const values: unknown[] = [projectId, boards];
  // Use explicit bounds so the date index also works with generic query plans.
  const bounds = [from && 'AND end_date>=$' + values.push(from), to && 'AND start_date<=$' + values.push(to)].filter(Boolean);
  const {rows} = await client.query<TimelineSnapshot['sprints'][number]>(`
    SELECT id,name,start_date::text AS "startDate",end_date::text AS "endDate",status
    FROM board_sprints WHERE project_id=$1 AND board_id=ANY($2::uuid[])
      AND deleted_at IS NULL AND start_date IS NOT NULL AND end_date IS NOT NULL ${bounds.join(' ')}
    ORDER BY start_date,id`, values);
  return rows;
}
