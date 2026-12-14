import {Controller, Delete, Get, HttpCode, Inject, Post, Put, Req} from '@nestjs/common';
import {
  attachIssueSecuritySchemeSchema, createIssueSecuritySchemeSchema, idSchema, issueSecurityAssociationSchema,
  issueSecurityImpactInputSchema, issueSecurityImpactSchema, issueSecurityMigrationSchema, issueSecuritySchemeSchema,
  pageResultSchema, pageSchema, updateIssueSecuritySchemeSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {emptyRestQuery, RestProjectScopeErrors, RestV3} from '../../core/rest-api';
import {IssueSecuritySchemes} from './security-schemes';

const empty = z.object({}).strict();

@Controller(['admin/issue-security-schemes','rest/api/3/issuesecurityschemes'])
@Require('permission-levels.admin')
export class AdminIssueSecurityController {
  constructor(@Inject(IssueSecuritySchemes) private readonly schemes: IssueSecuritySchemes) {}

  @Get()
  @ApiResponse(pageResultSchema(issueSecuritySchemeSchema))
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.schemes.list(parse(pageSchema, query));
  }

  @Post()
  @ApiResponse(issueSecuritySchemeSchema)
  create(@Req() req: ActorRequest, @ApiBody(createIssueSecuritySchemeSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.create(req.actor, parse(createIssueSecuritySchemeSchema, body));
  }

  @Get('migrations/:migrationId')
  @UnscopedParams('migrationId')
  @ApiResponse(issueSecurityMigrationSchema)
  migration(@ApiParam('migrationId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.migration(parse(idSchema, id));
  }

  @Post('migrations/:migrationId/retry')
  @UnscopedParams('migrationId')
  @HttpCode(200)
  @ApiResponse(issueSecurityMigrationSchema)
  retry(@Req() req: ActorRequest, @ApiParam('migrationId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.retry(req.actor, parse(idSchema, id));
  }

  @Get(':schemeId')
  @UnscopedParams('schemeId')
  @ApiResponse(issueSecuritySchemeSchema)
  read(@ApiParam('schemeId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.read(parse(idSchema, id));
  }

  @Put(':schemeId')
  @UnscopedParams('schemeId')
  @ApiResponse(issueSecuritySchemeSchema)
  update(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: unknown,
    @ApiBody(updateIssueSecuritySchemeSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.update(req.actor, parse(idSchema, id), parse(updateIssueSecuritySchemeSchema, body));
  }

  @Delete(':schemeId')
  @UnscopedParams('schemeId')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('schemeId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.remove(req.actor, parse(idSchema, id));
  }
}

@RestV3('project/:projectIdOrKey/issuesecuritylevelscheme')
@RestProjectScopeErrors()
@Require('permissions.manage','projectIdOrKey')
export class RestProjectIssueSecurityScheme {
  constructor(@Inject(IssueSecuritySchemes) private readonly schemes: IssueSecuritySchemes) {}

  @Get()
  @ApiResponse(issueSecurityAssociationSchema)
  get(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.association(req.scope!.projectId!);
  }
}

@Controller('projects/:projectId/permission-levels/scheme')
export class ProjectIssueSecurityController {
  constructor(@Inject(IssueSecuritySchemes) private readonly schemes: IssueSecuritySchemes) {}

  @Get()
  @Require('permissions.manage', 'projectId')
  @ApiResponse(issueSecurityAssociationSchema)
  read(@ApiParam('projectId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.association(parse(idSchema, id));
  }

  @Get('impact')
  @Require('permission-levels.admin')
  @UnscopedParams('projectId')
  @ApiResponse(issueSecurityImpactSchema)
  preview(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: unknown, @ApiQuery(issueSecurityImpactInputSchema) query: unknown) {
    const {schemeId} = parse(issueSecurityImpactInputSchema, query);
    return this.schemes.preview(req.actor, parse(idSchema, id), schemeId);
  }

  @Put()
  @Require('permission-levels.admin')
  @UnscopedParams('projectId')
  @ApiResponse(issueSecurityAssociationSchema.extend({projectId: idSchema}))
  attach(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) id: unknown,
    @ApiBody(attachIssueSecuritySchemeSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const {schemeId, replacements} = parse(attachIssueSecuritySchemeSchema, body);
    return this.schemes.attach(req.actor, parse(idSchema, id).toLowerCase(), schemeId, replacements);
  }
}
