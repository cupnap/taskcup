import {Controller, Get, Header, Inject, Put, Req, Res} from '@nestjs/common';
import {
  idSchema, issueScreensSchema, pageResultSchema, pageSchema, screenPinsSchema, screenSchema,
  type Actor, type Issue, type IssueScreens, type Screen, type ScreenField, type ScreenLayout, type ScreenPins,
} from '@taskcup/shared';
import {z} from 'zod';
import type {Response} from 'express';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {
  issueScreenColumns, issueScreenJoins, resolveIssueScreens, resolveScreenLayout, screenIssueType, screenVisibleFields, visibleIssueScreen,
} from '../screens';
import {IssueReader, missingIssue, visibleIssues, type IssueConnection} from './reader';
import {emptyIssueQuery, IssueScopeErrors} from './scope';
import {fieldsOnScreen} from './screen-validation';

const createQuery = z.object({typeId: idSchema.optional()}).strict();
const workflowScreenChoice = z.object({id: idSchema, name: z.string()});

@Controller('projects/:projectId/screens')
export class ProjectIssueScreensController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get('create')
  @Require('issue.create', 'projectId')
  @ApiResponse(screenSchema.nullable())
  @ApiAdditionalResponse(400)
  @ManualReadQuota()
  async creation(
    @Req() req: ActorRequest, @ApiParam('projectId', idSchema) projectId: string, @ApiQuery(createQuery) query: unknown,
    @Res() res: Response,
  ) {
    const {typeId} = parse(createQuery, query);
    const read = async () => {
      const type = await screenIssueType(this.db.pool, projectId, typeId);
      const {create} = await resolveIssueScreens(this.db.pool, projectId, type.id);
      if (!create) return null;
      const visible = await screenVisibleFields(this.db.pool, projectId, type.id, [create]);
      if (!await this.access.can(req.actor, 'issue.assign', {projectId}, this.db.pool, 'write')) visible.delete('assigneeId');
      if (type.subtask || !await this.access.can(req.actor, 'permissions.security', {projectId}, this.db.pool, 'write'))
        visible.delete('securityLevelId');
      return visibleIssueScreen(create, visible);
    };
    res.json(await chargeRead(req,read));
  }

  @Get('workflow')
  @Require('workflow.manage', 'projectId')
  @ApiResponse(pageResultSchema(workflowScreenChoice))
  choices(@ApiQuery(pageSchema) query: unknown) {
    return queryPage<z.output<typeof workflowScreenChoice>>(
      this.db, {sql: 'SELECT id,name FROM issue_screens'}, parse(pageSchema, query), byName,
    );
  }
}

function scoped(req: ActorRequest) {
  const {scope} = req;
  if (!scope?.issueId) throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
  return {id: scope.issueId, projectId: scope.projectId!};
}

async function readPins(client: IssueConnection, projectId: string, actor: Actor): Promise<ScreenPins> {
  if (actor.anonymous) return {fields: [], version: 0};
  const {rows: [pins]} = await client.query<ScreenPins>(
    'SELECT fields,version FROM issue_screen_pins WHERE project_id=$1 AND user_id=$2', [projectId, actor.id],
  );
  return pins ?? {fields: [], version: 0};
}

async function presentation(
  client: IssueConnection, issue: Pick<Issue, 'projectId' | 'typeId'>, other: ScreenField[],
  {view, edit}: {view: Screen | null; edit: Screen | null}, layout: ScreenLayout['fields'],
) {
  const {projectId, typeId} = issue;
  const visible = await screenVisibleFields(client, projectId, typeId, [view, edit], [...other, ...layout.map(field => field.field)]);
  const viewFields = view && new Set(fieldsOnScreen(view));
  const filteredLayout = layout.filter(({field}) => visible.has(field) && (!viewFields || viewFields.has(field)));
  const excluded = new Set<ScreenField>(['title', 'description']);
  for (const {field, section} of filteredLayout) {
    if (section === 'description' || section === 'hidden') excluded.add(field);
    else if (field !== 'title') excluded.delete(field);
  }
  return {
    view: visibleIssueScreen(view, visible),
    edit: visibleIssueScreen(edit, visible),
    layout: filteredLayout,
    canPinField: (field: ScreenField) =>
      field !== 'securityLevelId' && visible.has(field) && !excluded.has(field) && (!viewFields || viewFields.has(field)),
  };
}

type ScreenCard = Pick<Issue, 'projectId' | 'typeId'> &
  Pick<IssueScreens, 'view' | 'edit' | 'layout' | 'pins' | 'pinVersion'> & {archived: boolean};

async function readScreenCard(client: IssueConnection, access: AccessService, actor: Actor, scope: ReturnType<typeof scoped>) {
  // Archived issues remain readable with their screens; deleted issues do not.
  const visible = visibleIssues(access, actor, true);
  const values: unknown[] = [...visible.values];
  const issueId = '$' + values.push(scope.id);
  const projectId = '$' + values.push(scope.projectId);
  const userId = '$' + values.push(actor.anonymous ? null : actor.id);
  const {rows: [issue]} = await client.query<ScreenCard>(
    `SELECT i.project_id AS "projectId",i.type_id AS "typeId",p.archived OR i.archived_at IS NOT NULL AS archived,
      coalesce(l.fields,'[]') AS layout,coalesce(pins.fields,'{}') AS pins,coalesce(pins.version,0) AS "pinVersion",
      ${issueScreenColumns.edit},${issueScreenColumns.view}
     FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
     LEFT JOIN issue_screen_layouts l ON l.project_id=i.project_id AND l.type_id=i.type_id
     LEFT JOIN issue_screen_pins pins ON pins.project_id=i.project_id AND pins.user_id=${userId}
     ${issueScreenJoins('i.project_id', 'i.type_id')}
     WHERE i.id=${issueId} AND i.project_id=${projectId} AND i.deleted_at IS NULL`, values,
  );
  if (!issue) throw missingIssue();
  return issue;
}

@Controller('issues/:issueKey/screens')
@IssueScopeErrors()
export class IssueScreensController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @Require('issue.view', 'issueKey')
  @ApiResponse(issueScreensSchema)
  async detail(@Req() req: ActorRequest, @ApiQuery(emptyIssueQuery) query: unknown): Promise<IssueScreens> {
    parse(emptyIssueQuery, query);
    const {actor} = req;
    const {id, projectId} = scoped(req);
    const client = this.db.pool;
    const issue = await readScreenCard(client, this.access, actor, {id, projectId});
    const [canConfigure, canPin, {canPinField, ...screens}] = await Promise.all([
      !issue.archived && this.access.can(actor, 'screens.configure', {projectId}, client, 'write'),
      !issue.archived && this.access.can(actor, 'screens.pin', {projectId, issueId: id}, client, 'write'),
      presentation(client, issue, issue.pins, issue, issue.layout),
    ]);
    return {...screens, pins: issue.pins.filter(canPinField), pinVersion: issue.pinVersion, canConfigure, canPin};
  }

  @Put('pins')
  @Require('screens.pin', 'issueKey')
  @ApiResponse(screenPinsSchema)
  @ApiAdditionalResponse(400, 409)
  async pins(@Req() req: ActorRequest, @ApiBody(screenPinsSchema) body: unknown, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    const input = parse(screenPinsSchema, body);
    const {id, projectId} = scoped(req);
    const {actor} = req;
    return this.db.transaction(async ({client}) => {
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, projectId);
      await this.access.lockPermissionChanges(client, 'shared');
      await requireLiveMutationToken(client, actor, projectId);
      const issue = await this.reader.find(actor, {id}, client, true);
      if (issue.projectId !== projectId) throw new ApiError(409, 'CONFLICT', 'The issue changed projects');
      await this.access.requireProject(actor, 'screens.pin', projectId, client, id, 'write');
      const current = await readPins(client, projectId, actor);
      const resolved = await resolveIssueScreens(client, projectId, issue.typeId);
      const layout = await resolveScreenLayout(client, projectId, issue.typeId);
      const {canPinField} = await presentation(client, issue, [...input.fields, ...current.fields], resolved, layout.fields);
      if (input.fields.some(field => !canPinField(field)))
        throw new ApiError(400, 'SCREEN_FIELD_UNAVAILABLE', 'Field cannot be pinned on this screen');
      const fields = [...input.fields, ...current.fields.filter(field => !canPinField(field))];
      parse(screenPinsSchema.shape.fields, fields);
      const {rows: [updated]} = await client.query<ScreenPins>(
        `WITH updated AS (
           UPDATE issue_screen_pins SET fields=$3,version=version+1
           WHERE project_id=$1 AND user_id=$2 AND version=$4 AND version<2147483646 RETURNING version
         ), inserted AS (
           INSERT INTO issue_screen_pins(project_id,user_id,fields,version)
           SELECT $1,$2,$3,1 WHERE $4=0 ON CONFLICT DO NOTHING RETURNING version
         )
         SELECT version FROM updated UNION ALL SELECT version FROM inserted`,
        [projectId, actor.id, fields, input.version],
      );
      if (!updated) throw new ApiError(409, 'CONFLICT', 'Reload the latest pinned fields');
      return {version: updated.version, fields: input.fields};
    });
  }
}
