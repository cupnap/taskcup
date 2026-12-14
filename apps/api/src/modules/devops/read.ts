import { Inject, Injectable } from '@nestjs/common';
import type { Actor, DevopsItem, DevopsPage, DevopsProjectItem } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, Database, visibleIssues } from '../../core';
import { queryPage } from '../../core/pagination';
import { IssueReader } from '../issues';

type Row = {id:string;last_updated:Date;item:Omit<DevopsItem,'id'>};

function pageIssueScope(access:AccessService, actor:Actor, projectId:string) {
  // Leave $1 for the project and $2 for the record kind or the returned record IDs.
  const bind = (sql:string) => sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(Number(n)+2));
  const groups = !actor.readProjectId && !actor.anonymous && access.issueVisibilityGroups(actor,projectId);
  if (groups) return {
    with: `audience AS MATERIALIZED (${bind(groups.sql)})`,
    sql: `SELECT i.id,i.number FROM issues i CROSS JOIN audience v WHERE
      i.project_id=$1 AND i.archived_at IS NULL AND i.deleted_at IS NULL
      AND (v.project_wide OR v.author AND i.author_id=$3 OR v.assignee AND i.assignee_id=$3)
      AND (i.security_level_id IS NULL OR i.security_level_id=ANY(v.security_levels))`,
    values:groups.values,
  };
  const visible = visibleIssues(access,actor);
  return {
    sql: `SELECT i.id,i.number FROM (${bind(visible.sql)}) i WHERE i.project_id=$1`,
    values:visible.values,
  };
}

@Injectable()
export class DevopsRead {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
  ) {}

  issue(actor:Actor, key:string, page:DevopsPage) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue = await this.reader.find(actor,{key},client);
      await this.access.requireProject(actor,'vcs.view',issue.projectId,client,issue.id,'read');
      const canReadSecurity = await this.access.can(actor,'devops.security',{projectId:issue.projectId},client,'read');
      return this.page(client,issue.projectId,page,{
        from:`devops_issue_links l CROSS JOIN LATERAL (
          SELECT id,last_updated,project_id,kind,item FROM devops_records WHERE id=l.record_id LIMIT 1
        ) d`,
        sql:'l.issue_id=$3',values:[issue.id],canReadSecurity,
      },'issue:'+issue.id);
    });
  }

  project(actor:Actor, projectId:string, page:DevopsPage) {
    projectId = projectId.toLowerCase();
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      const scope = pageIssueScope(this.access, actor, projectId);
      const canReadSecurity = page.kind !== 'vulnerability' && page.kind !== undefined ? false
        : await this.access.can(actor,'devops.security',{projectId},client,'read');
      const associated = `(SELECT true FROM (${scope.sql}) v
        WHERE v.id=ANY(ARRAY(SELECT l.issue_id FROM devops_issue_links l WHERE l.record_id=d.id)) LIMIT 1) IS TRUE`;
      const discoverable = ` OR (d.discoverable AND NOT EXISTS (
        SELECT FROM devops_issue_links l WHERE l.record_id=d.id))`;
      const result = await this.page(client,projectId,page,{
        sql:'('+associated+(canReadSecurity ? discoverable : '')+')',
        with:scope.with && 'WITH '+scope.with+' ',
        values:scope.values,canReadSecurity,
      },'project:'+projectId);
      if (!result.items.length) return {...result, items:[] as DevopsProjectItem[]};
      const {rows} = await client.query<{record_id:string;keys:string[]}>(`
        WITH ${scope.with ? scope.with+', ' : ''}linked AS MATERIALIZED (
          SELECT record_id,issue_id FROM devops_issue_links WHERE record_id=ANY($2::uuid[])
        ), allowed AS MATERIALIZED (
          SELECT v.id,v.number FROM (${scope.sql}) v WHERE
            v.id=ANY(ARRAY(SELECT DISTINCT issue_id FROM linked))
        )
        SELECT l.record_id,array_agg((SELECT key FROM projects WHERE id=$1)||'-'||v.number ORDER BY v.number) AS keys
        FROM linked l JOIN allowed v ON v.id=l.issue_id GROUP BY l.record_id
      `,[projectId,result.items.map(item=>item.id),...scope.values]);
      const keys = new Map(rows.map(row=>[row.record_id,row.keys]));
      return {...result, items:result.items.map(item=>({...item,issueKeys:keys.get(item.id) ?? []}))};
    });
  }

  private async page(client:PoolClient, projectId:string, page:DevopsPage,
    visibility:{sql:string;with?:string;from?:string;values:readonly unknown[];canReadSecurity:boolean}, cursorContext:string) {
    const result = await queryPage<Row>(this.db,{
      sql:`SELECT d.id,d.last_updated,d.item FROM ${visibility.from ?? 'devops_records d'}
        WHERE d.project_id=$1 AND d.item IS NOT NULL AND ${page.kind ? 'd.kind=$2' : '$2::text IS NULL'} AND ${visibility.sql}
          ${visibility.canReadSecurity ? '' : "AND d.kind<>'vulnerability'"}`,
      values:[projectId,page.kind ?? null,...visibility.values],
      with:visibility.with,
      cursorContext:'devops:'+cursorContext+':'+(page.kind ?? 'all'),
      tupleSeek:true,
    },page,{keys:[{column:'last_updated',direction:'desc'}],id:{column:'id',direction:'desc'}},client);
    return {...result,items:result.items.map(({id,item})=>({...item,id}))};
  }
}
