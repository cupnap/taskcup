import { boardIdSchema, storyPointsSchema, tokenAllows, type Actor, type IssueListGroupValue, type IssueSummary } from '@taskcup/shared';
import type { AccessService,Transaction } from '../../core';
import { registerIssueExtension, type IssueConnection } from '../issues';
import { sprintHistoryProject } from './history-backfill';
import { boardDirectory } from './config';
import { retainedSprintMembership } from './sprint-scope';

type BoardFields = {id: string; storyPoints: number | null; sprint: string | null; rank: string | null};
const snapshots = new WeakMap<readonly IssueSummary[], Promise<BoardFields[]>>();

function present(field: Exclude<keyof BoardFields, 'id'>) {
  return async (issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) => {
    let snapshot = snapshots.get(issues);
    if (!snapshot) {
      snapshot = client.query<BoardFields>(
        `SELECT i.id,i.story_points AS "storyPoints",
          sprint.id AS sprint,
          CASE WHEN i.board_rank_override IS NOT NULL THEN i.board_rank END AS rank
          FROM unnest($1::uuid[],$2::uuid[]) AS visible(id,parent_id)
          JOIN issues i ON i.id=visible.id JOIN issue_types t ON t.id=i.type_id
          LEFT JOIN issues parent ON t.subtask AND parent.id=visible.parent_id AND parent.deleted_at IS NULL
          LEFT JOIN board_sprints sprint ON sprint.id=CASE WHEN t.subtask THEN parent.board_sprint_id ELSE i.board_sprint_id END
            AND sprint.deleted_at IS NULL`,
        [issues.map(({id}) => id), issues.map(({parentId}) => parentId)],
      ).then(({rows}) => rows);
      snapshots.set(issues, snapshot);
    }
    const result = new Map<string, BoardFields[typeof field]>();
    for (const row of await snapshot) if (row[field] !== null) result.set(row.id, row[field]);
    return result;
  };
}

async function sprintGroups(issues: readonly IssueSummary[], actor: Actor, client: IssueConnection, access: AccessService) {
  const groups = new Map<string, IssueListGroupValue[]>();
  if (!tokenAllows(actor, 'board.read')) return groups;
  const visible = boardDirectory(access, actor);
  const ids = '$' + (visible.values.length + 1);
  const projects = '$' + (visible.values.length + 2);
  const {rows} = await client.query<IssueListGroupValue & {issueId: string}>(`
    SELECT DISTINCT h.issue_id AS "issueId",s.id,s.name
      FROM board_sprint_history h
      JOIN unnest(${ids}::uuid[],${projects}::uuid[]) AS page(id,project_id)
        ON page.id=h.issue_id AND page.project_id=h.project_id
      JOIN board_sprints s ON s.id=h.sprint_id
      JOIN (${visible.sql}) board ON board.id=s.board_id
      WHERE s.deleted_at IS NULL AND ${retainedSprintMembership}`,
    [...visible.values, issues.map(issue => issue.id), issues.map(issue => issue.projectId)]);
  for (const {issueId, id, name} of rows) {
    const existing = groups.get(issueId);
    if (existing) existing.push({id, name});
    else groups.set(issueId, [{id, name}]);
  }
  return groups;
}

export function registerBoardIssueExtensions() {
  registerIssueExtension<number | null | undefined, number | null>({
    key: 'storyPoints',
    create: {
      schema: storyPointsSchema.optional(),
      async save({client}, {id}, points) {
        if (points !== undefined && points !== null)
          await client.query(
            `WITH estimated AS (UPDATE issues SET story_points=$2 WHERE id=$1 RETURNING id)
             UPDATE board_sprint_history h SET start_points=$2
             FROM estimated e,board_sprints s
             WHERE h.issue_id=e.id AND h.left_at IS NULL AND s.id=h.sprint_id AND s.status='active'`,
            [id, points],
          );
      },
    },
    update: {
      schema: storyPointsSchema,
      async save({client}, {id}, after, _actor, {issueStamp}) {
        const {rows: [row]} = await client.query<{story_points: number | null}>(
          'SELECT story_points FROM issues WHERE id=$1', [id],
        );
        const before = row?.story_points ?? null;
        if (before === after) return;
        const stamp = issueStamp ? ',updated_at=clock_timestamp()' : '';
        await client.query(`UPDATE issues SET story_points=$2${stamp} WHERE id=$1`, [id, after]);
        if (issueStamp) issueStamp.written = true;
        return {before, after};
      },
    },
    history: {labelKey: 'boards.storyPoints'},
    present: present('storyPoints'),
  });
  registerIssueExtension({key: 'rank', history: {labelKey: 'views-list.rank'}, present: present('rank')});
  registerIssueExtension({
    key: 'sprint', readAction: 'board.view', present: present('sprint'), listGroups: sprintGroups,
    history: {labelKey: 'boards.backlog.sprintName', async format(values, {issueId, client}) {
      const ids = values.filter((value): value is string => boardIdSchema.safeParse(value).success);
      if (!ids.length) return values.map(() => null);
      const {rows} = await client.query<{id: string; name: string}>(
        `SELECT s.id,s.name FROM board_sprints s WHERE s.id=ANY($1::uuid[]) AND NOT s.withdrawn AND EXISTS (
          SELECT 1 FROM board_sprint_history h JOIN issues i ON i.id=h.issue_id AND i.project_id=${sprintHistoryProject('h','s')}
          WHERE h.sprint_id=s.id AND h.issue_id=$2
        )`, [ids, issueId],
      );
      const names = new Map<string, string>(rows.map(({id,name}) => [id,name]));
      return values.map(value => typeof value === 'string' ? (names.get(value) ?? null) : null);
    }},
  });
}

// The caller holds the project order lock and supplies permission-checked issue IDs.
export async function restoreSprintMemberships(tx:Transaction,projectId:string,items:{id:string;next:string|null}[]) {
  if (!items.length) return;
  await tx.client.query(`UPDATE issues i SET board_sprint_id=x.next
    FROM unnest($2::uuid[],$3::uuid[]) x(id,next) WHERE i.project_id=$1 AND i.id=x.id
      AND i.board_sprint_id IS DISTINCT FROM x.next AND i.deleted_at IS NULL AND i.archived_at IS NULL`,
    [projectId,items.map(x=>x.id),items.map(x=>x.next)]);
}

export async function restoreStoryPoints(tx:Transaction,projectId:string,items:{id:string;points:number|null}[]) {
  if (!items.length) return;
  await tx.client.query(`UPDATE issues i SET story_points=x.points FROM unnest($2::uuid[],$3::float8[]) x(id,points)
    WHERE i.project_id=$1 AND i.id=x.id AND i.story_points IS DISTINCT FROM x.points`,
    [projectId,items.map(x=>x.id),items.map(x=>x.points)]);
}
