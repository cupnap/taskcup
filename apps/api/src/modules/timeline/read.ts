import {Inject, Injectable} from '@nestjs/common';
import {createHash} from 'node:crypto';
import type {Actor, TimelineQuery, TimelineRow, TimelineSnapshot} from '@taskcup/shared';
import {AccessService, Database, visibleIssues} from '../../core';
import {queryPage} from '../../core/pagination';
import {BoardConfig} from '../boards';
import {issueVersionSql} from '../issues';
import {aggregateWork, descendants, effectiveDates, emptyRollup, type Work} from './hierarchy';
import {TimelineConfig} from './settings';
import {readableSprintBoards, sprintAssignments, sprintLanes} from './sprints';

type Row = Omit<TimelineRow, 'progress' | 'rolledUpStart' | 'rolledUpEnd' | 'sprintDates'>;
type Peer = Pick<Work, 'hierarchyLevel' | 'sprintId' | 'startDate' | 'dueDate'>;
type RawDependency = Omit<TimelineSnapshot['dependencies'][number], 'conflict'> & {source: Peer; target: Peer};

function scope(access: AccessService, actor: Actor, projectId: string) {
  const visible = visibleIssues(access, actor);
  const values = [...visible.values, projectId];
  const project = '$' + values.length;
  const withSql = `WITH RECURSIVE visible AS NOT MATERIALIZED (
    SELECT * FROM (${visible.sql}) i WHERE i.project_id=${project}
  ) `;
  return {values, project, withSql};
}

function issueFilters(page: TimelineQuery, values: unknown[], project: string) {
  const bind = (value: string | number) => '$' + values.push(value);
  const typeMatch = page.level === undefined ? 'NOT subtask' : 'hierarchy_level BETWEEN 0 AND ' + bind(page.level);
  const where = [`i.type_id=ANY(ARRAY(SELECT id FROM issue_types WHERE project_id=${project} AND ${typeMatch}))`];
  if (page.statusId) where.push('i.status_id=' + bind(page.statusId));
  if (page.assigneeId) where.push(page.assigneeId === 'unassigned' ? 'i.assignee_id IS NULL' : 'i.assignee_id=' + bind(page.assigneeId));
  if (page.epicId) {
    const epic = bind(page.epicId);
    where.push(`(i.id=${epic} OR i.parent_id=${epic}) AND EXISTS (
      SELECT FROM visible parent JOIN issue_types pt ON pt.id=parent.type_id
      WHERE parent.id=${epic} AND pt.epic)`);
  }
  if (page.label) where.push('i.labels @> ARRAY[' + bind(page.label) + ']::text[]');
  if (page.completed === 'false') where.push(`(i.status_id=ANY(open.statuses) OR
    (i.parent_id IS NOT NULL AND i.type_id=ANY(open.child_types) AND EXISTS (
      SELECT FROM visible parent WHERE parent.id=i.parent_id AND parent.status_id=ANY(open.statuses)
      LIMIT 1)))`);
  return where.join(' AND ');
}

@Injectable()
export class TimelineRead {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly boards: BoardConfig, @Inject(TimelineConfig) private readonly config: TimelineConfig) {}

  read(actor: Actor, projectId: string, page: TimelineQuery): Promise<TimelineSnapshot> {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor, 'issue.view', projectId, client, undefined, 'read');
      const settings = await this.config.readEnabled(projectId, client);
      const scheduling = settings.childScheduling === 'off' || page.scheduleBySprint === undefined
        ? settings.childScheduling : page.scheduleBySprint === 'true' ? 'sprints' : 'dates';
      const canReadReleases = await this.access.can(actor, 'project.view', {projectId}, client, 'read');
      const canReadSprints = await this.access.can(actor, 'board.view', {projectId}, client, 'read');
      const boards = canReadSprints ? await readableSprintBoards(this.boards, actor, projectId, client) : [];
      const {values, project, withSql} = scope(this.access, actor, projectId);
      const parameters = [...values];
      // Keep issues outside the calendar window in the hierarchy. The window
      // controls the ruler and markers, and leaves unscheduled work reachable.
      // Page the indexed issue keys before decorating rows. Joining status,
      // type and parent in the keyset query creates an expensive sort after a
      // bulk import, when the planner underestimates the size of the project.
      const conditions = issueFilters(page, parameters, project);
      const completedScope = page.completed === 'false' ? `CROSS JOIN (
        SELECT ARRAY(SELECT id FROM issue_statuses WHERE project_id=${project} AND category<>'done') AS statuses,
          ARRAY(SELECT id FROM issue_types WHERE project_id=${project} AND hierarchy_level=0) AS child_types
      ) open` : '';
      const result = await queryPage<Pick<Row, 'id' | 'number'>>(this.db, {
        with: withSql,
        sql: `SELECT i.id,i.number FROM visible i ${completedScope} WHERE ${conditions}`,
        values: parameters,
        cursorContext: JSON.stringify(['project.timeline', projectId, page.statusId, page.epicId, page.assigneeId, page.label, page.completed, page.level]),
      }, page, {keys: [{column: 'number', direction: 'desc'}], id: {column: 'id', direction: 'desc'}}, client);
      const ids = result.items.map(item => item.id);
      const list = '$' + (values.length + 1);
      // Resolve shared parents once per page. With stale statistics a
      // correlated parent lookup can scan the project for each child.
      const editGrant = this.access.issueReadGrantScope(actor, 'issue.edit');
      const editSql = editGrant.sql.replace(/\$(\d+)/g, (_, bind: string) => '$' + (values.length + 1 + Number(bind)));
      const user = '$' + (values.length + editGrant.values.length + 2);
      const items = ids.length ? (await client.query<Row>(withSql + `,
        selected AS MATERIALIZED (SELECT * FROM visible WHERE id=ANY(${list}::uuid[])),
        parents AS MATERIALIZED (
          SELECT id FROM visible WHERE id=ANY(
            ARRAY(SELECT DISTINCT parent_id FROM selected WHERE parent_id IS NOT NULL))
        ), edit_grant AS MATERIALIZED (
          SELECT * FROM (${editSql}) g WHERE g.id=${project}
        )
        SELECT i.id,p.key || '-' || i.number AS key,i.number,i.title,parent.id AS "parentId",
          t.epic,i.epic_color AS color,s.category AS status,t.hierarchy_level AS "hierarchyLevel",
          ${issueVersionSql('i.updated_at')} AS version,
          NOT p.archived AND (${scheduling !== 'off'} OR t.hierarchy_level>0) AND coalesce(
            g.general OR (g.author AND i.author_id=${user}::uuid)
              OR (g.assignee AND i.assignee_id=${user}::uuid),false) AS "canEditDates",
          i.start_date::text AS "startDate",i.due_date::text AS "dueDate",
          i.board_sprint_id AS "sprintId"
        FROM selected i LEFT JOIN parents parent ON parent.id=i.parent_id JOIN issue_types t ON t.id=i.type_id
        JOIN issue_statuses s ON s.id=i.status_id JOIN projects p ON p.id=${project}
        LEFT JOIN edit_grant g ON true
        ORDER BY i.number DESC,i.id DESC`, [...values, ids, ...editGrant.values, actor.id])).rows : [];
      const roots = new Set(items.filter(item => item.hierarchyLevel > 0).map(item => item.id));
      // Resolve the edge endpoints using the issue primary key before joining
      // them twice. With stale issue statistics the unrestricted self-join can
      // repeatedly scan the whole issue heap even for a single page of links.
      const edges = ids.length ? (await client.query<RawDependency>(withSql + `,
        edges AS MATERIALIZED (
          SELECT id,source_id,target_id FROM issue_links WHERE source_id=ANY(${list}::uuid[]) AND kind='blocks'
          UNION ALL
          SELECT id,source_id,target_id FROM issue_links
          WHERE target_id=ANY(${list}::uuid[]) AND NOT source_id=ANY(${list}::uuid[]) AND kind='blocks'
        ), peers AS MATERIALIZED (
          SELECT i.id,i.number,i.start_date,i.due_date,t.hierarchy_level,i.board_sprint_id
          FROM visible i JOIN issue_types t ON t.id=i.type_id
          WHERE i.id=ANY(ARRAY(SELECT source_id FROM edges UNION SELECT target_id FROM edges))
        )
        SELECT l.id,l.source_id AS "sourceId",l.target_id AS "targetId",
          p.key || '-' || source.number AS "sourceKey",p.key || '-' || target.number AS "targetKey",
          jsonb_build_object('startDate',source.start_date,'dueDate',source.due_date,
            'hierarchyLevel',source.hierarchy_level,'sprintId',source.board_sprint_id) AS source,
          jsonb_build_object('startDate',target.start_date,'dueDate',target.due_date,
            'hierarchyLevel',target.hierarchy_level,'sprintId',target.board_sprint_id) AS target
        FROM edges l JOIN peers source ON source.id=l.source_id JOIN peers target ON target.id=l.target_id
        JOIN projects p ON p.id=${project}
        ORDER BY l.id`, [...values, ids])).rows : [];
      for (const {source, target, sourceId, targetId} of edges) {
        if (source.hierarchyLevel > 0 && (!source.startDate || !source.dueDate)) roots.add(sourceId);
        if (target.hierarchyLevel > 0 && (!target.startDate || !target.dueDate)) roots.add(targetId);
      }
      const work = await descendants(client, withSql, values, [...roots]);
      const assignmentCandidates = new Map<string, Pick<Work,'id'|'hierarchyLevel'|'sprintId'>>(items.map(row => [row.id,row]));
      if (scheduling === 'sprints') {
        for (const row of work) assignmentCandidates.set(row.id,row);
        for (const {source, target, sourceId, targetId} of edges) {
          assignmentCandidates.set(sourceId,{...source,id:sourceId});
          assignmentCandidates.set(targetId,{...target,id:targetId});
        }
      }
      const assignments = scheduling === 'off' ? new Map() : await sprintAssignments(client, projectId, boards, assignmentCandidates.values());
      const progressById = aggregateWork(work, scheduling, assignments);
      const dependencies = edges.map(({source, target, ...edge}) => {
        const {end} = effectiveDates(source, scheduling, progressById.get(edge.sourceId), assignments.get(edge.sourceId));
        const {start} = effectiveDates(target, scheduling, progressById.get(edge.targetId), assignments.get(edge.targetId));
        return {...edge, conflict: !!end && !!start && end >= start};
      });

      const window = [page.from ?? null, page.to ?? null];
      const sprints = page.cursor ? [] : await sprintLanes(client, projectId, boards, page);
      const releases = !page.cursor && canReadReleases ? (await client.query<TimelineSnapshot['releases'][number]>(`
        SELECT id,name,release_date::text AS "releaseDate",released FROM release_versions
        WHERE project_id=$1 AND NOT archived AND release_date IS NOT NULL
          AND ($2::date IS NULL OR release_date>=$2) AND ($3::date IS NULL OR release_date<=$3)
        ORDER BY release_date,id`, [projectId, ...window])).rows : [];

      return {
        ...result, dependencies, sprints, releases, childScheduling: settings.childScheduling,
        sprintScope: createHash('sha256').update(boards.sort().join(',')).digest('hex'),
        items: items.map(item => ({
          ...item, ...(assignments.get(item.id) ?? {sprintId:null,sprintDates:null}),
          ...(progressById.get(item.id) ?? emptyRollup()),
        })),
      };
    });
  }
}
