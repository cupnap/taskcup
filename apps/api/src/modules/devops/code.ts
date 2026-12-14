import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import { devopsProjectCodeQuerySchema, pageResultSchema, vcsDevelopmentItemSchema } from '@taskcup/shared';
import { AccessService, Database, parse, Require, visibleIssues, type ActorRequest } from '../../core';
import { ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { displayDevelopmentItem, type VcsDevelopmentRow } from '../vcs';

@Controller('projects/:projectId/devops/code')
@Require('vcs.view','projectId')
export class DevopsCodeController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(vcsDevelopmentItemSchema))
  items(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,@ApiQuery(devopsProjectCodeQuerySchema) input:unknown) {
    const page = parse(devopsProjectCodeQuerySchema,input);
    const visible = visibleIssues(this.access,actor);
    const project = '$'+(visible.values.length+1);
    const kind = page.kind ? ' AND l.kind=$'+(visible.values.length+2) : '';
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      await client.query("SET LOCAL enable_nestloop=off; SET LOCAL work_mem='16MB'");
      // Resolve visibility for linked issue IDs via the primary key, including after a bulk import with stale statistics.
      const result = await queryPage<VcsDevelopmentRow>(this.db,{
        with:`WITH linked AS MATERIALIZED (
            SELECT l.item_id,l.issue_id FROM vcs_issue_links l WHERE l.matched_project_id=${project}${kind}
          ), allowed AS MATERIALIZED (
            SELECT i.id FROM (${visible.sql}) i WHERE i.project_id=${project}
              AND i.id=ANY(ARRAY(SELECT DISTINCT issue_id FROM linked))
          ) `,
        sql:`SELECT v.id,v.kind,v.external_id,v.title,v.url,v.author,v.happened_at,v.status,v.reviewers,
            jsonb_build_object('id',r.id,'name',r.name,'provider',c.provider) AS repository
          FROM vcs_items v JOIN vcs_repositories r ON r.id=v.repository_id
          JOIN vcs_repository_projects m ON m.repository_id=r.id AND m.project_id=${project}
          JOIN vcs_connections c ON c.id=r.connection_id
          WHERE NOT v.deleted
            AND (v.kind<>'request' OR coalesce(v.happened_at,v.observed_at)>=statement_timestamp()-interval '30 days')
            AND v.id IN (
            SELECT l.item_id FROM linked l JOIN allowed i ON i.id=l.issue_id
          )`,
        values:[...visible.values,projectId,...(page.kind ? [page.kind] : [])],
        cursorContext:'devops:code:'+projectId+':'+(page.kind ?? 'all'),
      },page,{keys:[{column:'happened_at',direction:'desc',nulls:'last'}],id:{column:'id',direction:'desc'}},client);
      return {...result,items:result.items.map(displayDevelopmentItem)};
    });
  }
}
