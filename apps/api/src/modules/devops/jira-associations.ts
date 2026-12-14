import { issueKeySchema, type Actor } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { visibleIssues, type AccessService } from '../../core';
import { numericId, type JiraAssociations } from './jira-schemas';

export type JiraIssue = {id:string;key:string;project_id:string};
type Resolved = JiraIssue & {reference:string};
type UnknownAssociations = {associationType:string;values:string[]}[];

function issueRef(value:string, numeric:boolean) {
  const key = issueKeySchema.safeParse(value);
  if (key.success) return key.data;
  if (numeric && numericId.safeParse(value).success) return value;
  return null;
}

function supported(type:string) {
  return type==='issueKeys' || type==='issueIdOrKeys';
}

export function referencedIssues(association:JiraAssociations) {
  return [
    ...(association.issueKeys ?? []).map(value=>issueRef(value,false)),
    ...(association.associations ?? []).flatMap(({associationType,values})=>supported(associationType)
      ? values.map(value=>issueRef(value,associationType==='issueIdOrKeys')) : []),
  ].filter((ref):ref is string=>ref!==null);
}

export async function resolveJiraIssues(client:PoolClient,access:AccessService,actor:Actor,refs:readonly string[],project?:string) {
  const references = [...new Set(refs)];
  if (!references.length) return new Map<string,JiraIssue>();
  const scope = visibleIssues(access,actor);
  const projects = access.accessibleProjects(actor,'devops.publish','action');
  const writable = projects.sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(scope.values.length+Number(n)));
  const keys = '$'+(scope.values.length+projects.values.length+1);
  const ids = '$'+(scope.values.length+projects.values.length+2);
  const target = '$'+(scope.values.length+projects.values.length+3);
  const {rows} = await client.query<Resolved>(`
    WITH input_refs AS MATERIALIZED (
      SELECT k.ref,coalesce(i.id,a.issue_id) AS issue_id
      FROM unnest(${keys}::text[]) k(ref)
      JOIN projects p ON p.key=split_part(k.ref,'-',1)
      LEFT JOIN issues i ON i.project_id=p.id AND i.number=split_part(k.ref,'-',2)::int
      LEFT JOIN issue_ops_key_aliases a ON a.project_id=p.id AND a.number=split_part(k.ref,'-',2)::int
      WHERE coalesce(i.id,a.issue_id) IS NOT NULL
      UNION ALL
      SELECT n.jira_id::text,n.issue_id FROM devops_jira_issue_ids n WHERE n.jira_id=ANY(${ids}::bigint[])
    ), allowed AS MATERIALIZED (
      SELECT v.id,v.number,v.project_id FROM (${scope.sql}) v
      WHERE v.id=ANY(ARRAY(SELECT issue_id FROM input_refs))
        AND v.project_id IN (SELECT id FROM (${writable}) w)
        AND (${target}::uuid IS NULL OR v.project_id=${target})
    )
    SELECT i.id,i.project_id,p.key||'-'||i.number AS key,r.ref AS reference
    FROM input_refs r JOIN allowed i ON i.id=r.issue_id JOIN projects p ON p.id=i.project_id`,
  [...scope.values,...projects.values,references.filter(ref=>ref.includes('-')),references.filter(ref=>!ref.includes('-')),project ?? null]);
  return new Map(rows.map(({reference,...issue})=>[reference,issue]));
}

export class JiraIssueAssociations {
  private readonly keys = new Set<string>();
  private readonly associations = new Map<string,Set<string>>();

  constructor(private readonly issues:Map<string,JiraIssue>) {}

  resolve(input:JiraAssociations) {
    const result = new Map<string,JiraIssue>();
    const find = (value:string,numeric:boolean) => {
      const ref = issueRef(value,numeric);
      const issue = ref && this.issues.get(ref);
      if (issue) result.set(issue.id,issue);
      return !!issue;
    };
    for (const value of input.issueKeys ?? []) if (!find(value,false)) this.keys.add(value);
    for (const {associationType,values} of input.associations ?? []) {
      for (const value of values) {
        if (supported(associationType) && find(value,associationType==='issueIdOrKeys')) continue;
        const unknown = this.associations.get(associationType) ?? new Set<string>();
        unknown.add(value);
        this.associations.set(associationType,unknown);
      }
    }
    return [...result.values()];
  }

  unknown() {
    const unknownAssociations:UnknownAssociations = [...this.associations].map(([associationType,values])=>({
      associationType,values:[...values],
    }));
    return {unknownIssueKeys:[...this.keys],unknownAssociations};
  }
}
