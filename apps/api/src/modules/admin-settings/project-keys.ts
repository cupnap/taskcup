import {Controller, Header, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {pageSchema, projectKeyPolicySchema, projectKeyPreviewSchema, type ProjectKeyConflict} from '@taskcup/shared';
import {AccessService, Database, parse, ReadOnly, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {assertProjectKeyPolicy, evaluateProjectKeyPolicy, fullProjectKeyExpression} from '../../core/project-key-policy';

@Controller('admin/settings/project-keys')
export class ProjectKeyPolicyController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Post('preview')
  @Require('admin-settings.inspect')
  @ReadOnly()
  @Header('Cache-Control','private, no-store')
  @HttpCode(200)
  @ApiResponse(projectKeyPreviewSchema)
  @ApiAdditionalResponse(503)
  preview(
    @Req() req: ActorRequest,
    @ApiBody(projectKeyPolicySchema) body: unknown,
    @ApiQuery(pageSchema) query: unknown,
  ) {
    const policy = parse(projectKeyPolicySchema,body);
    const page = parse(pageSchema,query);
    const projects = this.access.visibleProjectReferences(req.actor,true);
    const visible = projects.idsSql ?? projects.sql;
    const max = '$' + (projects.values.length + 1);
    const pattern = '$' + (projects.values.length + 2);
    return this.db.transaction(async ({client}) => {
      await assertProjectKeyPolicy(client,policy);
      return evaluateProjectKeyPolicy(client, matches => queryPage<ProjectKeyConflict>(this.db,{
        // Apply the permission and regex filters to candidates from the key index.
        sql:`SELECT p.id,p.key FROM projects p
          CROSS JOIN LATERAL (
            SELECT 1 WHERE CASE WHEN p.id IN (${visible})
              THEN length(p.key)>${max} OR NOT ${matches('p.key COLLATE "C"', pattern)} ELSE false END
            LIMIT 1
          ) incompatible`,
        values:[...projects.values,policy.projectKeyMaxLength,fullProjectKeyExpression(policy)],
        // Unique keys let the index order the page while IDs remain in signed cursors.
        constantSortColumns:['id'],
        tupleCursor:true,
      },page,{keys:[{column:'key'}],id:{column:'id'}},client));
    });
  }
}
