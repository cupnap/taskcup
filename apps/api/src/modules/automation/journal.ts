import {Inject,Injectable} from '@nestjs/common';
import {type Actor,type AutomationRun} from '@taskcup/shared';
import {AccessService,Database} from '../../core';
import {queryPage} from '../../core/pagination';
import {AutomationRules,type AutomationPage} from './rules';
import {automationCommentAudiences,automationCommentAudienceSql} from './visibility';
import type {TraceEntry} from './interpreter';

type JournalRow=Omit<AutomationRun,'createdAt'|'trace'> & {createdAt:Date;issueKeys:Record<string,string>;trace:TraceEntry[];canReadLog:boolean};

@Injectable()
export class AutomationJournal {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(AutomationRules) private readonly rules:AutomationRules) {}

  async list(actor:Actor,project:string|null,id:string|null,page:AutomationPage) {
    if(id) await this.rules.get(project,id);
    const visible=this.access.visibleIssueReferences(actor,true);
    const values:unknown[]=[...visible.values];
    const scopeFilters:string[]=[];
    const projectParam=project && '$'+values.push(project);
    if(projectParam) scopeFilters.push('r.rule_project_id='+projectParam);
    const ruleParam=id && '$'+values.push(id);
    if(ruleParam) scopeFilters.push('r.rule_id='+ruleParam);
    const viewer='$'+values.push(actor.id);
    const projectScope=this.access.accessibleProjects(actor,'project.view','read');
    const offset=values.length;
    const accessible=projectScope.sql.replace(/\$(\d+)/g,(_,index:string)=>'$'+(offset+Number(index)));
    values.push(...projectScope.values);
    const restrictedFilters=['r.worklog_restriction IS NOT NULL',...scopeFilters];
    if(projectParam) restrictedFilters.push('r.project_id='+projectParam);
    const filters=[...scopeFilters,`(r.worklog_restriction IS NULL OR (r.project_id,r.worklog_restriction) IN (
      SELECT id,subject FROM worklog_audience))`,automationCommentAudienceSql('r','source.project_id')];
    const audience=automationCommentAudiences(viewer,scopeFilters.map(filter=>'AND '+filter).join(' '));
    // Resolve each distinct issue referenced by a candidate exactly once. LIMIT 1
    // keeps the indexed issue lookup correlated even with stale cardinality estimates.
    // A missing target removes the entire run before the outer cursor/limit.
    const result=await queryPage<JournalRow>(this.db,{
      with:`WITH ${audience}, restricted_projects AS MATERIALIZED (
        SELECT DISTINCT r.project_id FROM automation_runs r WHERE ${restrictedFilters.join(' AND ')}
      ), worklog_audience AS MATERIALIZED (
        SELECT p.id,unnest(permission_subjects(${viewer},p.id,false)) AS subject FROM restricted_projects rp
        CROSS JOIN LATERAL (SELECT id FROM (${accessible}) visible_projects WHERE id=rp.project_id LIMIT 1) p
      ) `,
      sql:`SELECT r.id,r.rule_id AS "ruleId",d.name AS "ruleName",
        r.project_id AS "projectId",r.issue_id AS "issueId",r.status,r.steps,r.code,r.trace,r.created_at AS "createdAt",
        targets.keys AS "issueKeys",CASE WHEN r.trace @? '$[*].messageIssueIds' THEN
          d.actor_id=${viewer} AND d.owner_id=${viewer} AND d.version=r.rule_version ELSE true END AS "canReadLog"
        FROM automation_runs r JOIN automation_rules d ON d.id=r.rule_id
        LEFT JOIN issues source ON source.id=r.issue_id CROSS JOIN LATERAL (
          SELECT coalesce(jsonb_object_agg(ref.id,readable.key),'{}') AS keys FROM (
            SELECT r.issue_id AS id WHERE r.issue_id IS NOT NULL
            UNION SELECT (t->>'issueId')::uuid FROM jsonb_array_elements(r.trace) t WHERE t->>'issueId' IS NOT NULL
          ) ref
          LEFT JOIN LATERAL (SELECT p.key||'-'||i.number AS key FROM (${visible.sql}) i
            JOIN projects p ON p.id=i.project_id WHERE i.id=ref.id LIMIT 1) readable ON true
          HAVING count(readable.key)=count(*)
        ) targets WHERE ${filters.join(' AND ')}`,values,
    },page,{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
    const logIssues=[...new Set(result.items.flatMap(row=>row.canReadLog?row.trace.flatMap(item=>item.messageIssueIds??[]):[]))];
    const allowed=new Set(logIssues.length?(await this.db.pool.query<{id:string}>(
      `SELECT id FROM (${visible.sql}) v WHERE id=ANY($${visible.values.length+1}::uuid[])`,[...visible.values,logIssues])).rows.map(row=>row.id):[]);
    return {...result,items:result.items.map(({createdAt,issueKeys,canReadLog,...row})=>({...row,createdAt:createdAt.toISOString(),
      issueKey:row.issueId?issueKeys[row.issueId]!:null,
      trace:row.trace.map(({messageIssueIds,message,...item})=>({...item,issueKey:item.issueId?issueKeys[item.issueId]!:null,
        ...(message!==undefined && (!messageIssueIds || canReadLog && messageIssueIds.every(issue=>allowed.has(issue))) && {message})}))}))};
  }
}
