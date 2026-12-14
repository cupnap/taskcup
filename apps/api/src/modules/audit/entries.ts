import {auditQuerySchema,type AuditEntry} from '@taskcup/shared';
import type {z} from 'zod';

const area = 'taskcup_audit_area(a.action,a.route)';
export const entryColumns = `a.id,a.at,a.actor_id AS "actorId",a.via,a.oauth_client_id AS "oauthClientId",
  c.client_name AS "oauthClientName",a.plugin_key AS "pluginKey",a.credential_id AS "credentialId",a.action,
  a.object_id AS "objectId",a.project_id AS "projectId",a.event,a.object_name AS "objectName",host(a.ip) AS ip,
  a.user_agent AS "userAgent",a.outcome,${area} AS area,a.coverage_level AS level,
  jsonb_strip_nulls(jsonb_build_object('method',a.method,'route',a.route,'rows',a.row_count,'filter',a.export_filter,
    'cancelledJobs',a.cancelled_jobs,'issueKeys',a.issue_keys)) AS details`;
export const entrySource = 'FROM audit_entries a LEFT JOIN mcp_audit_clients c ON c.entry_id=a.id';
export const auditSort = {keys:[{column:'at',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;

export function auditEntries(filters: Omit<z.output<typeof auditQuerySchema>,'cursor'|'limit'>) {
  const where:string[] = [];
  const values:string[] = [];
  for (const [condition,value] of [
    ['a.at >=',filters.from],['a.at <=',filters.to],['a.actor_id =',filters.actorId],
    ['a.action =',filters.action],['a.project_id =',filters.projectId],[area+' =',filters.area],
    ['a.outcome =',filters.outcome],['a.ip =',filters.ip],
  ] as const) {
    if (value) where.push(condition+' $'+values.push(value));
  }
  return {
    sql:`SELECT ${entryColumns} ${entrySource}` + (where.length ? ' WHERE '+where.join(' AND ') : ''),
    values,
    cursorContext:JSON.stringify(['audit.entries',filters.from,filters.to,filters.actorId,filters.action,filters.projectId,
      filters.area,filters.outcome,filters.ip]),
  };
}

export type StoredAuditEntry = Omit<AuditEntry,'at'> & {at:Date};
