import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import {
  devopsCycleIssueSchema, devopsCycleQuerySchema, devopsDeploymentIssueSchema, devopsDeploymentReportItemSchema,
  devopsDeploymentReportQuerySchema, devopsReportQuerySchema, devopsReportsSchema, idSchema, pageResultSchema, pageSchema,
  type Actor, type DevopsCycleIssue, type DevopsDeploymentIssue, type DevopsDeploymentReportItem, type DevopsReports,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, parse, Require, UnscopedParams, visibleIssues, type ActorRequest } from '../../core';
import { ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';

const successfulProduction = "d.environment_type='production'";
const successfulDeployment = "d.kind='deployment' AND d.item IS NOT NULL AND d.status='successful'";
const issueColumns = "i.id,p.key||'-'||i.number AS key,i.title";
type DeploymentBatch = {id:string;last_updated:Date;item:Omit<DevopsDeploymentReportItem,'id'|'issueCount'>;issue_count:number};
type Cycle = Pick<DevopsCycleIssue,'id'|'cycleSeconds'> & {first_commit_at:Date;deployed_at:Date};
type Week = DevopsReports['weeks'][number] & {prior_cycle_seconds:number|null};

function reportScope(access:AccessService, actor:Actor, projectId:string, week?:string) {
  const scope = visibleIssues(access,actor);
  const values = [...scope.values,projectId,week ?? null];
  const project = '$'+(scope.values.length+1);
  const date = '$'+values.length;
  const sql = `WITH anchor AS (
      SELECT date_trunc('week',coalesce(${date}::date,(statement_timestamp() AT TIME ZONE 'UTC')::date)::timestamp)::date AS week
    ), report_range AS (
      SELECT week,week-84 AS first_week,
        ((week+7)::timestamp AT TIME ZONE 'UTC') AS until_at,
        (week::timestamp AT TIME ZONE 'UTC') AS week_at FROM anchor
    ), visible_issues AS NOT MATERIALIZED (
      SELECT id FROM (${scope.sql}) i WHERE i.project_id=${project}
    )`;
  return {sql,values,project};
}

function linkedDeployments(project:string, from:string) {
  return `WITH candidates AS MATERIALIZED (
      SELECT d.id,d.last_updated,d.environment_type,l.issue_id
      FROM devops_records d JOIN devops_issue_links l ON l.record_id=d.id CROSS JOIN report_range b
      WHERE d.project_id=${project} AND ${successfulDeployment}
        AND d.last_updated >= ${from} AND d.last_updated < b.until_at AND d.last_updated <= statement_timestamp()
    ), allowed AS MATERIALIZED (
      SELECT id FROM visible_issues WHERE id=ANY(ARRAY(SELECT DISTINCT issue_id FROM candidates))
    ) SELECT c.* FROM candidates c JOIN allowed i ON i.id=c.issue_id`;
}

function cycles(project:string) {
  return `, latest_production AS (
      SELECT issue_id,max(last_updated) AS deployed_at FROM deployment_links
      WHERE environment_type='production' GROUP BY issue_id
    ), newer AS (
        SELECT DISTINCT l.issue_id FROM devops_records d JOIN devops_issue_links l ON l.record_id=d.id
        CROSS JOIN report_range b
        WHERE d.project_id=${project} AND l.issue_id=ANY(ARRAY(SELECT issue_id FROM latest_production))
          AND ${successfulDeployment} AND ${successfulProduction}
          AND d.last_updated>=b.until_at AND d.last_updated<=statement_timestamp()
    ), latest AS MATERIALIZED (
      SELECT recent.* FROM latest_production recent WHERE recent.issue_id NOT IN (SELECT issue_id FROM newer)
    ), first_commits AS (
      SELECT l.issue_id,min(v.happened_at) AS first_commit_at
      FROM vcs_issue_links l JOIN vcs_items v ON v.id=l.item_id AND v.kind=l.kind
      JOIN vcs_repository_projects m ON m.repository_id=v.repository_id AND m.project_id=${project}
      WHERE l.issue_id=ANY(ARRAY(SELECT issue_id FROM latest))
        AND l.kind='commit' AND l.matched_project_id=${project} AND NOT v.deleted AND v.happened_at IS NOT NULL
      GROUP BY l.issue_id
    ), issue_cycles AS (
      SELECT x.issue_id,x.deployed_at,c.first_commit_at,
        extract(epoch FROM x.deployed_at-c.first_commit_at)::float8 AS "cycleSeconds"
      FROM latest x JOIN first_commits c USING(issue_id)
      WHERE x.deployed_at>=c.first_commit_at
        AND (x.deployed_at AT TIME ZONE 'UTC') < (c.first_commit_at AT TIME ZONE 'UTC')+interval '1 year'
    )`;
}

const weekOf = (column:string) => "date_trunc('week',"+column+" AT TIME ZONE 'UTC')::date";

@Controller('projects/:projectId/devops/reports')
@Require('vcs.view','projectId')
export class DevopsReportsController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
  ) {}

  private read<T>(actor:Actor, projectId:string, read:(client:PoolClient)=>Promise<T>) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor,'vcs.view',projectId,client,undefined,'read');
      await client.query("SET LOCAL enable_nestloop=off; SET LOCAL work_mem='16MB'");
      return read(client);
    });
  }

  @Get()
  @ApiResponse(devopsReportsSchema)
  overview(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,@ApiQuery(devopsReportQuerySchema) input:unknown) {
    const query = parse(devopsReportQuerySchema,input);
    const {sql,values,project} = reportScope(this.access,actor,projectId,query.week);
    const deploymentSql = linkedDeployments(project,"b.first_week::timestamp AT TIME ZONE 'UTC'");
    return this.read(actor,projectId,async (client):Promise<DevopsReports>=>{
      const {rows} = await client.query<Week>(`${sql}, deployment_links AS MATERIALIZED (
          ${deploymentSql}
        )${cycles(project)}, batch_sizes AS (
          SELECT id,last_updated,environment_type,count(*)::int AS batch_size FROM deployment_links GROUP BY id,last_updated,environment_type
        ), deployment_weeks AS (
          SELECT ${weekOf('last_updated')} AS week,
            count(*) FILTER (WHERE environment_type='production')::int AS production,
            count(*) FILTER (WHERE environment_type='staging')::int AS staging,
            count(*) FILTER (WHERE environment_type='testing')::int AS testing,
            count(*) FILTER (WHERE environment_type='development')::int AS development,
            count(*) FILTER (WHERE environment_type='unmapped')::int AS unmapped,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY batch_size) FILTER (WHERE environment_type='production') AS median_batch_size
          FROM batch_sizes GROUP BY 1
        ), cycle_weeks AS (
          SELECT ${weekOf('deployed_at')} AS week, count(*)::int AS issue_count,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY "cycleSeconds") AS median_cycle_seconds
          FROM issue_cycles GROUP BY 1
        ), baseline AS (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY c."cycleSeconds") AS prior_cycle_seconds
          FROM issue_cycles c CROSS JOIN report_range r WHERE c.deployed_at < r.week_at
        ), weeks AS (
          SELECT g.week::date FROM report_range b
          CROSS JOIN LATERAL generate_series(b.first_week::timestamp,b.week::timestamp,interval '7 days') AS g(week)
        )
        SELECT w.week::text AS "startDate",coalesce(d.production,0) AS deployments,
          jsonb_build_object('production',coalesce(d.production,0),'staging',coalesce(d.staging,0),
            'testing',coalesce(d.testing,0),'development',coalesce(d.development,0),'unmapped',coalesce(d.unmapped,0)) AS "deploymentsByEnvironment",
          d.median_batch_size AS "medianBatchSize",c.median_cycle_seconds AS "medianCycleSeconds",coalesce(c.issue_count,0) AS "issueCount",
          b.prior_cycle_seconds
        FROM weeks w LEFT JOIN deployment_weeks d USING(week) LEFT JOIN cycle_weeks c USING(week)
        CROSS JOIN baseline b ORDER BY w.week`,values);
      const weeks = rows.map(({prior_cycle_seconds:_baseline,...week})=>week);
      const previous = weeks.slice(0,-1);
      const enoughDeploymentData = previous.filter(week=>week.deployments>0).length>=4;
      const enoughCycleData = previous.filter(week=>week.issueCount>0).length>=4;
      return {weeks,previousMedianCycleSeconds:enoughCycleData ? rows[0]!.prior_cycle_seconds : null,
        previousMeanDeployments:enoughDeploymentData ? previous.reduce((sum,week)=>sum+week.deployments,0)/12 : null};
    });
  }

  @Get('cycle')
  @ApiResponse(pageResultSchema(devopsCycleIssueSchema))
  cycle(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,@ApiQuery(devopsCycleQuerySchema) input:unknown) {
    const page = parse(devopsCycleQuerySchema,input);
    const {sql,values,project} = reportScope(this.access,actor,projectId,page.week);
    return this.read(actor,projectId,async client=>{
      const result = await queryPage<Cycle>(this.db,{
        with:`${sql}, deployment_links AS (${linkedDeployments(project,'b.week_at')})${cycles(project)} `,
        sql:`SELECT c.issue_id AS id,c.deployed_at,c.first_commit_at,c."cycleSeconds" FROM issue_cycles c`,
        values,cursorContext:'devops:cycle:'+projectId+':'+(page.week ?? 'current'),
      },page,{keys:[{column:'cycleSeconds',direction:'desc'}],id:{column:'id',direction:'desc'}},client);
      if (!result.items.length) return {items:[],nextCursor:result.nextCursor};
      const {rows} = await client.query<DevopsDeploymentIssue>(`
        SELECT ${issueColumns} FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.id=ANY($1::uuid[])`,
      [result.items.map(item=>item.id)]);
      const issues = new Map(rows.map(item=>[item.id,item]));
      return {...result,items:result.items.map(({first_commit_at,deployed_at,...item})=>({
        ...item,...issues.get(item.id)!,firstCommitAt:first_commit_at.toISOString(),deployedAt:deployed_at.toISOString(),
      }))};
    });
  }

  @Get('deployments')
  @ApiResponse(pageResultSchema(devopsDeploymentReportItemSchema))
  deployments(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,
    @ApiQuery(devopsDeploymentReportQuerySchema) input:unknown) {
    const page = parse(devopsDeploymentReportQuerySchema,input);
    const {sql,values,project} = reportScope(this.access,actor,projectId,page.week);
    const environment = page.environment ? ' WHERE l.environment_type=$'+values.push(page.environment) : '';
    return this.read(actor,projectId,async client=>{
      const result = await queryPage<DeploymentBatch>(this.db,{
        with:`${sql}, deployment_links AS (${linkedDeployments(project,'b.week_at')}) `,
        sql:`SELECT d.id,d.last_updated,d.item,count(*)::int AS issue_count
          FROM deployment_links l JOIN devops_records d ON d.id=l.id${environment}
          GROUP BY d.id`,
        values,cursorContext:'devops:deployment-frequency:'+projectId+':'+(page.week ?? 'current')+':'+(page.environment ?? 'all'),
      },page,{keys:[{column:'last_updated',direction:'desc'}],id:{column:'id',direction:'desc'}},client);
      return {...result,items:result.items.map(({id,item,issue_count})=>({
        id,displayName:item.displayName,pipelineId:item.pipelineId,provider:item.provider,environment:item.environment,
        lastUpdated:item.lastUpdated,url:item.url,issueCount:issue_count,
      }))};
    });
  }

  @Get('deployments/:recordId/issues')
  @UnscopedParams('recordId')
  @ApiResponse(pageResultSchema(devopsDeploymentIssueSchema))
  deploymentIssues(@Req() {actor}:ActorRequest,@Param('projectId') projectId:string,
    @ApiParam('recordId',idSchema) id:string,@ApiQuery(pageSchema) input:unknown) {
    const recordId = parse(idSchema,id);
    const page = parse(pageSchema,input);
    const scope = visibleIssues(this.access,actor);
    const values = [...scope.values,projectId,recordId];
    const project = '$'+(values.length-1);
    const record = '$'+values.length;
    return this.read(actor,projectId,async client=>{
      const sql = `SELECT ${issueColumns},i.number
        FROM devops_records d JOIN devops_issue_links l ON l.record_id=d.id
        JOIN (${scope.sql}) i ON i.id=l.issue_id AND i.project_id=d.project_id JOIN projects p ON p.id=i.project_id
        WHERE d.id=${record} AND d.project_id=${project} AND ${successfulDeployment} AND d.last_updated<=statement_timestamp()`;
      const result = await queryPage<DevopsDeploymentIssue & {number:number}>(this.db,{
        sql,values,cursorContext:'devops:deployment-issues:'+projectId+':'+recordId,
      },page,{keys:[{column:'number'}],id:{column:'id'}},client);
      if (!result.items.length) {
        const visible = page.cursor && await client.query<{visible:boolean}>(`SELECT EXISTS(${sql}) AS visible`,values);
        if (!visible || !visible.rows[0]?.visible) throw new ApiError(404,'NOT_FOUND','Resource not found');
      }
      return {...result,items:result.items.map(({number:_number,...item})=>item)};
    });
  }
}
