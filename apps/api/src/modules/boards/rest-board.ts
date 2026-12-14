import {Delete, Get, HttpCode, Inject, Post, Req, UseFilters} from '@nestjs/common';
import {taskcupUnion,taskcupNumber,boardIdSchema, boardKindSchema, type BoardSummary, createBoardSchema, idSchema, nameSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {restEntityRef,restExternalIds,restInternalId} from '../../core/rest-ids';
import {AgileV1, emptyRestQuery, jiraPage, restProjectRef} from '../../core/rest-api';
import {ClientSignal, QueryBusyFilter, QueryService, SavedFilters} from '../query';
import {BoardConfig} from './config';
import {BoardRead} from './read';
import {RestBoardActions} from './rest-actions';
import {BoardSprints} from './sprints';
import {
  agileBoard, agileBoardSchema, agileEpic, agileEpicSchema, agileIssueMove, agileIssuePage,
  agileIssueQuery, agilePageOf, agilePageQuery, agileQuickFilterSchema, agileSprint, agileSprintSchema,
  pageIssues, pageValues,publicAgileBoards,publicAgileEpics,publicAgileSprints, rankField, sprintListQuery, type AgileIssueInput,
} from './rest-schema';

const list = agilePageQuery.extend({
  type:boardKindSchema.optional(), name:z.string().trim().min(1).max(255).regex(/^[^\0]*$/).optional(),
  projectKeyOrId:restProjectRef.optional(),
});
const location = z.discriminatedUnion('type',[
  z.object({type:z.literal('project'), projectKeyOrId:restProjectRef}).strict(),
  z.object({type:z.literal('user'), accountId:boardIdSchema.optional()}).strict(),
]);
const create = z.object({name:nameSchema, type:boardKindSchema, filterId:boardIdSchema.optional(),location:location.optional()}).strict()
  .refine(input => input.filterId || input.location?.type === 'project', 'Choose a board filter or project');
const configurationSchema = agileBoardSchema.extend({
  filter:z.object({id:idSchema}).nullable(),
  columnConfig:z.object({columns:z.array(z.object({
    name:z.string(),statuses:z.array(z.object({id:idSchema})),max:taskcupNumber().int().nonnegative().nullable(),
  }))}),
  ranking:z.object({rankCustomFieldId:z.literal(rankField)}),
  estimation:z.object({type:z.literal('field'),field:z.object({fieldId:z.literal('storyPoints'),displayName:z.string()})}),
});
const missingFilter = () => new ApiError(404, 'NOT_FOUND', 'Quick filter not found on this board');

@AgileV1('board')
@UseFilters(QueryBusyFilter)
export class AgileBoardController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
    @Inject(QueryService) private readonly queries: QueryService,
    @Inject(RestBoardActions) private readonly actions: RestBoardActions,
  ) {}

  @Get()
  @Require('board.read')
  @ApiResponse(agilePageOf(agileBoardSchema))
  async list(@Req() req: ActorRequest, @ApiQuery(list) query: unknown) {
    const input = parse(list,query);
    const projectId = input.projectKeyOrId ? await this.project(req.actor,input.projectKeyOrId) : undefined;
    const page = await jiraPage(this.db,req,input,page=>this.config.list(req.actor,page,projectId,false,input));
    const result = pageValues(page,agileBoard);
    return {...result,values:await publicAgileBoards(this.db,result.values)};
  }

  @Post()
  @Require('board.configure')
  @ApiResponse(agileBoardSchema)
  async create(@Req() req: ActorRequest, @ApiBody(create) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const {type,name,filterId,location:target} = parse(create,body);
    const projectId = target?.type === 'project'
      ? await this.project(req.actor,target.projectKeyOrId)
      : await this.projectForFilter(req.actor,filterId!);
    const location = target?.type === 'user' ? {kind:'user' as const,id:target.accountId ?? req.actor.id}
      : target ? {kind:'project' as const,id:projectId} : undefined;
    const input = parse(createBoardSchema,{name,kind:type,filterId,location});
    return this.present(await this.config.create(req.actor,projectId,input));
  }

  private async project(actor: ActorRequest['actor'], ref: string) {
    try {
      const {projectId} = await this.access.resolveScope('projectIdOrKey',ref);
      await this.access.requireProject(actor,'board.view',projectId,undefined,undefined,'read');
      return projectId;
    } catch (error) {
      if (error instanceof ApiError && error.getStatus() === 404) throw new ApiError(404,'NOT_FOUND','Project not found');
      throw error;
    }
  }

  private async projectForFilter(actor: ActorRequest['actor'], id: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const filter = await this.filters.find(actor,id,client);
      const projectScope = filter.share.kind === 'public' ? filter.share.id : undefined;
      const referenced = await this.queries.boardProjectScope(client,actor,filter.q,projectScope);
      const visible = this.access.accessibleProjects(actor,'board.view','read');
      const offset = visible.values.length;
      const projects = referenced.sql.replace(/\$(\d+)/g,(_,n:string) => '$' + (offset + Number(n)));
      const {rows:[project]} = await client.query<{id:string}>(
        `SELECT id FROM (${visible.sql}) visible WHERE id IN (${projects}) ORDER BY id LIMIT 1`,
        [...visible.values,...referenced.values],
      );
      if (!project) throw new ApiError(400, 'INVALID_INPUT', 'Select a visible project for this board');
      return project.id;
    });
  }

  @Get('filter/:filterId')
  @Require('board.read')
  @UnscopedParams('filterId')
  @ApiResponse(agilePageOf(agileBoardSchema))
  async byFilter(@Req() req: ActorRequest, @ApiParam('filterId',boardIdSchema) id: unknown, @ApiQuery(agilePageQuery) query: unknown) {
    const input = parse(agilePageQuery,query);
    const filterId = parse(boardIdSchema,id);
    await this.filters.find(req.actor,filterId);
    const page = await jiraPage(this.db,req,input,page=>this.config.list(req.actor,page,undefined,false,{filterId}));
    const result = pageValues(page,agileBoard);
    return {...result,values:await publicAgileBoards(this.db,result.values)};
  }

  @Get(':boardId')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agileBoardSchema)
  async detail(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.present(await this.config.publicDetail(req.actor,await this.boardId(id)));
  }

  @Delete(':boardId')
  @HttpCode(204)
  @Require('board.configure')
  @UnscopedParams('boardId')
  async remove(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    await this.config.delete(req.actor,await this.boardId(id));
  }

  @Get(':boardId/configuration')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(configurationSchema)
  async configuration(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const board = await this.config.publicDetail(req.actor,await this.boardId(id));
    return {
      ...await this.present(board),
      filter: board.filterId && !board.filterMissing ? {id:board.filterId} : null,
      columnConfig:{columns:board.columns.map(({name,statusIds,wipLimit}) => ({name,statuses:statusIds.map(id => ({id})),max:wipLimit}))},
      ranking:{rankCustomFieldId:rankField},
      estimation:{type:'field' as const,field:{fieldId:'storyPoints' as const,displayName:'Story points'}},
    };
  }

  private async quickFilters(actor: ActorRequest['actor'], id: unknown) {
    const board = await this.config.readable(actor,await this.boardId(id));
    const external = (await restExternalIds(this.db.pool,'boards',[board.id])).get(board.id);
    if (!external) throw new ApiError(404,'NOT_FOUND','Board not found');
    return board.quickFilters.map(({id,name,q},position)=>({id,name,jql:q,position,boardId:Number(external)}));
  }

  @Get(':boardId/quickfilter')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agilePageOf(agileQuickFilterSchema))
  async quickFilterList(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(agilePageQuery) query: unknown) {
    const input = parse(agilePageQuery,query);
    const filters = await this.quickFilters(req.actor,id);
    const boardId = await this.boardId(id);
    const page = await jiraPage(this.db,req,input,page=>queryPage<z.infer<typeof agileQuickFilterSchema>>(this.db,{
      sql:'SELECT * FROM jsonb_to_recordset($1::jsonb) AS f(id uuid,name text,jql text,position integer,"boardId" double precision)',
      values:[JSON.stringify(filters)], cursorContext:'agile.quickFilters/' + boardId,
    },page,{keys:[{column:'position'}],id:{column:'id'}}));
    return pageValues(page,filter => filter);
  }

  @Get(':boardId/quickfilter/:quickFilterId')
  @Require('board.read')
  @UnscopedParams('boardId','quickFilterId')
  @ApiResponse(agileQuickFilterSchema)
  async quickFilter(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiParam('quickFilterId',boardIdSchema) filter: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const filterId = parse(boardIdSchema,filter);
    const found = (await this.quickFilters(req.actor,id)).find(item => item.id === filterId);
    if (!found) throw missingFilter();
    return found;
  }

  @Get(':boardId/sprint')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agilePageOf(agileSprintSchema))
  async sprintList(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(sprintListQuery) query: unknown) {
    const input = parse(sprintListQuery,query);
    const boardId = await this.boardId(id);
    const page = await jiraPage(this.db,req,input,page=>this.sprints.restList(req.actor,boardId,page,input.state));
    const result = pageValues(page,({sprint,originBoardId})=>agileSprint(sprint,originBoardId));
    return {...result,values:await publicAgileSprints(this.db,result.values)};
  }

  @Get(':boardId/epic')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agilePageOf(agileEpicSchema))
  async epicList(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiQuery(agilePageQuery) query: unknown) {
    const input = parse(agilePageQuery,query);
    const board = await this.config.readable(req.actor,await this.boardId(id));
    const result = pageValues(await jiraPage(this.db,req,input,page=>this.read.epics(req.actor,board,page)),agileEpic);
    return {...result,values:await publicAgileEpics(this.db,result.values)};
  }

  @Get(':boardId/issue')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agileIssuePage)
  issues(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    return this.issuePage(req,id,parse(agileIssueQuery,query),{},signal);
  }

  @Get(':boardId/backlog')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(agileIssuePage)
  backlog(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    return this.issuePage(req,id,parse(agileIssueQuery,query),{backlog:true},signal);
  }

  @Get(':boardId/sprint/:sprintId/issue')
  @Require('board.read')
  @UnscopedParams('boardId','sprintId')
  @ApiResponse(agileIssuePage)
  async sprintIssues(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown, @ApiParam('sprintId',restEntityRef) sprint: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    return this.issuePage(req,id,parse(agileIssueQuery,query),{sprintId:await restInternalId(this.db.pool,'board_sprints',sprint)},signal);
  }

  @Get(':boardId/epic/:epicId/issue')
  @Require('board.read')
  @UnscopedParams('boardId','epicId')
  @ApiResponse(agileIssuePage)
  async epicIssues(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiParam('epicId',taskcupUnion([restEntityRef,z.literal('none')])) epic: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    return this.issuePage(req,id,parse(agileIssueQuery,query),{epicId:epic==='none' ? 'none' : await restInternalId(this.db.pool,'issues',epic)},signal);
  }

  @Post(':boardId/issue')
  @HttpCode(204)
  @Require('board.order')
  @UnscopedParams('boardId')
  async move(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiBody(agileIssueMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const input = parse(agileIssueMove,body);
    const board = await this.config.detail(req.actor,await this.boardId(id));
    const first = board.kind === 'kanban' && board.columns.some(column => column.backlog)
      ? board.columns.find(column => !column.backlog) : undefined;
    await this.actions.move(req.actor,board.id,input,first ? {columnId:first.id} : {});
  }

  private async present(board:BoardSummary) {
    const [result] = await publicAgileBoards(this.db,[agileBoard(board)]);
    if (!result) throw new ApiError(404,'NOT_FOUND','Board not found');
    return result;
  }

  private boardId(ref:unknown) {
    return restInternalId(this.db.pool,'boards',ref);
  }

  private async issuePage(req:ActorRequest, id: unknown, input: AgileIssueInput,
    selection: {backlog?:true;sprintId?:string;epicId?:string}, signal: AbortSignal) {
    const board = await this.config.detail(req.actor,await this.boardId(id));
    const page = await jiraPage(this.db,req,input,page=>
      this.read.agileCards(req.actor,board,page,{...selection,jql:input.jql},signal));
    return pageIssues(this.db,page,input.fields);
  }
}
