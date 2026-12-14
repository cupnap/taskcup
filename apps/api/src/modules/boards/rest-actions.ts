import {Inject, Injectable} from '@nestjs/common';
import {boardEpicAssignmentSchema, boardMoveSchema, idSchema, type Actor} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, visibleIssues} from '../../core';
import {resolveRestIds} from '../../core/rest-ids';
import {issueKeyParts, type IssueConnection} from '../issues';
import {BoardConfig} from './config';
import {BoardMoves} from './move';

type References = {issues:string[];rankBeforeIssue?:string;rankAfterIssue?:string};
type Placement = {sprintId?:string|null;columnId?:string;statusId?:string};

@Injectable()
export class RestBoardActions {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardMoves) private readonly moves: BoardMoves,
  ) {}

  async issueIds(actor: Actor, refs: string[], connection: IssueConnection = this.db.pool) {
    const resolvedRefs = await resolveRestIds(connection,'issues',refs);
    const existing = resolvedRefs.filter((value):value is string=>value!==null);
    const byId = existing.filter(ref => idSchema.safeParse(ref).success);
    const byKey = existing.filter(ref => !idSchema.safeParse(ref).success).map(ref => ({ref,parts:issueKeyParts(ref)}));
    const visible = visibleIssues(this.access, actor);
    const values: unknown[] = [...visible.values];
    const bind = (value: unknown) => '$' + values.push(value);
    const {rows} = await connection.query<{ref:string;id:string}>(
      `WITH visible AS NOT MATERIALIZED (${visible.sql}), refs AS (
          SELECT i.id::text AS ref,i.id FROM visible i WHERE i.id=ANY(${bind(byId)}::uuid[])
          UNION ALL
          SELECT w.ref, allowed.id
          FROM unnest(${bind(byKey.map(x => x.ref))}::text[],${bind(byKey.map(x => x.parts[0]))}::text[],
            ${bind(byKey.map(x => x.parts[1]))}::int[]) w(ref,key,number)
          JOIN projects p ON p.key=w.key LEFT JOIN issues native ON native.project_id=p.id AND native.number=w.number
            AND native.deleted_at IS NULL AND native.archived_at IS NULL
          LEFT JOIN issue_ops_key_aliases a ON a.project_id=p.id AND a.number=w.number
          JOIN visible allowed ON allowed.id=coalesce(native.id,a.issue_id)
        ) SELECT ref,id FROM refs`, values,
    );
    const resolved = new Map(rows.map(row => [row.ref,row.id]));
    return resolvedRefs.map(ref => {
      const id = ref && resolved.get(ref);
      if (!id) throw new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');
      return id;
    });
  }

  private async resolve(actor: Actor, input: References) {
    const {issues,rankBeforeIssue,rankAfterIssue} = input;
    const refs = [...issues, ...(rankBeforeIssue ? [rankBeforeIssue] : []), ...(rankAfterIssue ? [rankAfterIssue] : [])];
    const ids = await this.issueIds(actor, refs);
    const position = Object.fromEntries(refs.map((ref,index) => [ref,ids[index]!]));
    return {
      issueIds: ids.slice(0,issues.length),
      beforeId: rankBeforeIssue ? position[rankBeforeIssue] : undefined,
      afterId: rankAfterIssue ? position[rankAfterIssue] : undefined,
    };
  }

  async rank(actor: Actor, input: References, epicsOnly = false) {
    const {issueIds,...anchors} = parse(boardMoveSchema, {version:1,...await this.resolve(actor,input)});
    return this.moves.rank(actor, issueIds, anchors, epicsOnly);
  }

  async move(actor: Actor, boardId: string, input: References, placement: Placement) {
    const board = await this.config.readable(actor, boardId);
    const resolved = await this.resolve(actor,input);
    const move = parse(boardMoveSchema,{version:board.version,...resolved,...placement});
    const result = await this.moves.move(actor,board.id,move,{keepUnanchoredRank:true});
    if (result.kind === 'chooseTransition')
      throw new ApiError(409, 'BOARD_TRANSITION_REQUIRED', 'Select a workflow transition to move these issues');
  }

  async backlog(actor: Actor, input: References, boardId?: string) {
    const board = boardId
      ? await this.config.detail(actor,boardId)
      : await this.projectBoard(actor,input.issues);
    if (board.kind === 'scrum') return this.move(actor,board.id,input,{sprintId:null});
    const backlogColumn = board.columns.find(column => column.backlog);
    if (!backlogColumn) throw new ApiError(409, 'BACKLOG_UNAVAILABLE', 'This Kanban board has no backlog column');
    return this.move(actor,board.id,input,{columnId:backlogColumn.id});
  }

  async assignEpic(actor: Actor, input: References, epicId: string | null) {
    const board = await this.projectBoard(actor,[...input.issues,...(epicId ? [epicId] : [])]);
    const issueIds = await this.issueIds(actor,input.issues);
    await this.moves.assignEpic(actor,board.id,parse(boardEpicAssignmentSchema,{issueIds,epicId}));
  }

  private async projectBoard(actor: Actor, refs: string[]) {
    const ids = await this.issueIds(actor,refs);
    const {rows:projects} = await this.db.pool.query<{id:string}>(
      'SELECT DISTINCT project_id AS id FROM issues WHERE id=ANY($1::uuid[])',[ids],
    );
    if (projects.length !== 1) throw new ApiError(400, 'INVALID_INPUT', 'Choose issues in one project');
    const {rows:[board]} = await this.db.pool.query<{id:string}>(
      "SELECT id FROM boards WHERE project_id=$1 AND filter_id IS NULL ORDER BY (kind='scrum') DESC,id LIMIT 1",
      [projects[0]!.id],
    );
    if (!board) throw new ApiError(404, 'NOT_FOUND', 'Board not found');
    return this.config.detail(actor,board.id);
  }
}
