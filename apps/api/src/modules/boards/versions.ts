import { Inject, Injectable } from '@nestjs/common';
import type { Actor, BoardVersionAssignment, CreateVersion, Screen } from '@taskcup/shared';
import { requireLiveMutationToken } from '../../core/token-admission';
import { AccessService, ApiError, Database } from '../../core';
import { auditContext } from '../../core/audit';
import { lockIssueConfiguration, lockProjectIssueConfiguration } from '../../core/issue-configuration';
import { requireFieldsOnScreen, requireScreenValues, visibleIssues } from '../issues';
import { QueryService } from '../query';
import {
  checkVersionDates, hasKanbanReleaseIssues, insertVersion, lockVersionCatalogue, mutateBoardVersionMembers,
  queueKanbanTransfer, validateVersionIds, versionBusy,
} from '../releases';
import { resolveIssueScreens } from '../screens';
import { BoardConfig } from './config';

type VersionCard = {id: string; projectId: string; typeId: string; epic: boolean};

export { kanbanPendingIssue } from '../releases';

@Injectable()
export class BoardVersions {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(QueryService) private readonly queries: QueryService,
  ) {}

  assign(actor: Actor, boardId: string, input: BoardVersionAssignment) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await this.access.lockPermissionChanges(client, 'shared');
      const board = await this.config.readable(actor, boardId, client, true);
      const visible = visibleIssues(this.access, actor);
      const values: unknown[] = [];
      const bind = (value: unknown) => '$' + values.push(value);
      const matches = board.filterId ? await this.config.matchedRows(actor, board, client, input.issueIds) : undefined;
      const scope = matches ? matches(bind) : `SELECT * FROM (${visible.sql}) scoped
        WHERE project_id=$${visible.values.length + 1} AND id=ANY($${visible.values.length + 2}::uuid[])`;
      if (!matches) values.push(...visible.values, board.projectId, input.issueIds);
      const projects = matches ? (await client.query<{id: string}>(
        `SELECT DISTINCT candidate.project_id AS id FROM (${scope}) candidate ORDER BY id`, values,
      )).rows.map(({id}) => id) : [board.projectId];
      for (const projectId of projects) await lockProjectIssueConfiguration(client, projectId);
      const {rows} = await client.query<VersionCard>(
        `SELECT i.id,i.project_id AS "projectId",i.type_id AS "typeId",t.epic
         FROM issues i JOIN (${scope}) candidate ON candidate.id=i.id
         JOIN issue_types t ON t.project_id=i.project_id AND t.id=i.type_id
         ORDER BY i.id FOR UPDATE OF i`, values,
      );
      if (rows.length !== input.issueIds.length || matches && (await client.query(scope, values)).rowCount !== rows.length)
        throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
      const lockedProjects = new Set(projects);
      const groups = new Map<string, VersionCard[]>();
      for (const card of rows) {
        const {id, projectId} = card;
        if (!lockedProjects.has(projectId)) throw new ApiError(409, 'CONFLICT', 'The issue changed projects');
        await this.access.requireProject(actor, 'issue.edit', projectId, client, id, 'write');
        const group = groups.get(projectId);
        if (group) group.push(card);
        else groups.set(projectId, [card]);
      }
      if (input.versionId && groups.size !== 1)
        throw new ApiError(404, 'NOT_FOUND', 'Version not found in the selected issues’ project');
      for (const [projectId, cards] of groups) {
        const screens = new Map<string, Screen | null>();
        for (const {typeId} of cards) {
          if (!screens.has(typeId)) screens.set(typeId, (await resolveIssueScreens(client, projectId, typeId)).edit);
          requireFieldsOnScreen(['fixVersions'], screens.get(typeId));
        }
        if ([...screens.values()].some(screen => screen !== null)) await requireLiveMutationToken(client, actor, projectId);
        if (input.versionId) await validateVersionIds(client, projectId, [input.versionId]);
        const changed = await mutateBoardVersionMembers(
          tx, actor.id, cards.map(({id}) => id), input.versionId, input.versionId ? 'append' : 'clear',
        );
        for (const {id, typeId, epic} of cards) {
          const screen = screens.get(typeId);
          if (screen) await requireScreenValues(client, id, projectId, {id: typeId, epic}, screen);
        }
        if (changed) tx.publish({type: 'releases.assignments.changed', payload: {
          projectId, actorId: actor.id, versionId: input.versionId,
        }});
      }
    });
  }

  release(actor: Actor, boardId: string, input: CreateVersion) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      const board = await this.config.readable(actor, boardId, client, true);
      const {projectId} = board;
      await requireLiveMutationToken(client, actor, projectId);
      await this.access.requireProject(actor, 'board.view', projectId, client);
      await this.access.requireProject(actor, 'releases.manage', projectId, client, undefined, 'write');
      if (board.kind !== 'kanban') throw new ApiError(400, 'KANBAN_BOARD_REQUIRED', 'Releases from a board require Kanban');
      const audit = auditContext.getStore();
      if (audit) {
        audit.action = 'releases.manage';
        audit.projectId = projectId;
      }
      const releaseDate = input.releaseDate ?? new Date().toISOString().slice(0, 10);
      checkVersionDates(input.startDate, releaseDate);
      // Competing starts are serialized across boards in this project. Issue writes do not take this lock.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.kanban.release:' || $1::uuid::text,0))", [projectId]);
      if ((await client.query(
        `SELECT 1 FROM release_version_transfers WHERE project_id=$1 AND state<>'completed'
           AND event->'payload'->>'operation'='kanbanRelease'`, [projectId],
      )).rowCount) throw versionBusy();
      const {rows: [scope]} = await client.query<{statusIds: string[]; lastNumber: number}>(
        `SELECT ARRAY(
           SELECT status_id FROM board_column_statuses WHERE board_id=$1 AND project_id=$2 AND column_id=(
             SELECT id FROM board_columns WHERE board_id=$1 AND NOT backlog ORDER BY position DESC LIMIT 1
           )
         ) AS "statusIds",coalesce((SELECT max(number) FROM issues WHERE project_id=$2),0) AS "lastNumber"`,
        [boardId, projectId],
      );
      const ready = {...scope!, projectId};
      const {q, reader} = await this.config.filterContext(actor, board, client);
      const matches = q === undefined ? undefined : await this.queries.boardFilterRows(client, reader, projectId, [q]);
      if (!await hasKanbanReleaseIssues(client, this.access, actor, ready, matches))
        throw new ApiError(409, 'KANBAN_NO_RELEASE_ISSUES', 'There are no completed issues ready to release');
      await lockVersionCatalogue(client, projectId);
      const version = await insertVersion(client, projectId, {...input, releaseDate});
      return queueKanbanTransfer(tx, actor, {
        ...ready, kind: 'kanban', sourceId: version.id, targetId: null, boardId,
        ...(board.filterId && q !== undefined ? {filter: {id: board.filterId, q, token: actor.token}} : {}),
      });
    });
  }
}
