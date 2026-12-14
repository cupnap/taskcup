import type { Actor, SiteProjectStreamHeader } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';

export async function archiveOmissions(client:PoolClient,access:AccessService,actor:Actor,projectId:string,uploadId:string,
  header:SiteProjectStreamHeader) {
  const projects = access.accessibleProjects(actor,'project.view','read');
  const issues = access.visibleIssues(actor);
  const peer = issues.sql.replace(/\$(\d+)/g,(_,n:string)=>'$'+(projects.values.length+Number(n)));
  const args = [...projects.values,...issues.values,projectId,uploadId,header.source.key];
  const project = '$'+(args.length-2), upload = '$'+(args.length-1), sourceKey = '$'+args.length;
  const {rows} = await client.query<{code:string;reference:string|null;count:number}>(`
    WITH records AS MATERIALIZED (
      SELECT record->>'kind' AS kind,record->'data' AS payload FROM site_export_project_upload_records
      WHERE upload_id=${upload} AND (record->>'kind') IN
        ('principal','projectReference','link','resolution','version','versionLink','fieldDefinition','fieldContext','fieldValue')
    ), fields AS MATERIALIZED (
      SELECT a.*,f.id AS target_id,customfield_options(f,${project},NULL) AS target_options
      FROM records r CROSS JOIN LATERAL jsonb_to_record(r.payload) a(id uuid,name text,kind text,options jsonb)
      LEFT JOIN LATERAL (SELECT d.id FROM customfield_definitions d WHERE d.name=a.name AND d.kind=a.kind
        AND customfield_applies(d,${project},NULL)
        ORDER BY (d.id=a.id) DESC,(d.owner_project_id=${project}) DESC NULLS LAST,d.id LIMIT 1) target ON true
      LEFT JOIN customfield_definitions f ON f.id=target.id
      WHERE r.kind='fieldDefinition'
    ), context_choices AS MATERIALIZED (
      SELECT r.payload->>'field' AS field,option->>'id' AS id FROM records r
      CROSS JOIN LATERAL jsonb_array_elements(r.payload->'options') option WHERE r.kind='fieldContext'
    ), values_to_map AS (
      SELECT distinct r.payload->>'kind' AS kind,r.payload->>'name' AS name,r.payload->>'field' AS field,v.id
      FROM records r CROSS JOIN LATERAL jsonb_array_elements_text(CASE jsonb_typeof(r.payload->'value')
        WHEN 'string' THEN jsonb_build_array(r.payload->'value') WHEN 'array' THEN r.payload->'value' ELSE '[]'::jsonb END) v(id)
      WHERE r.kind='fieldValue' AND r.payload->>'kind' IN ('version','versions','select','radio','multiselect','checkboxes','cascade')
    ), failed AS (
      SELECT 'UNMATCHED_GROUP' AS code,r.payload->>'name' AS reference FROM records r
      WHERE r.kind='principal' AND r.payload->>'token' LIKE 'group:%'
        AND NOT EXISTS(SELECT FROM permission_groups g WHERE g.name=r.payload->>'name')
      UNION ALL SELECT 'UNMATCHED_PRINCIPAL',r.payload->>'name' FROM records r
      WHERE r.kind='principal' AND r.payload->>'token' LIKE 'role:%'
        AND NOT EXISTS(SELECT FROM permission_roles role WHERE role.name=r.payload->>'name')
      UNION ALL SELECT 'UNMATCHED_RESOLUTION',r.payload->>'name' FROM records r
      WHERE r.kind='resolution' AND NOT EXISTS(SELECT FROM issue_resolutions v
        WHERE lower(v.name)=lower(r.payload->>'name') AND v.retired_at IS NULL)
      UNION ALL SELECT 'UNMATCHED_PROJECT',r.payload->>'key' FROM records r
      WHERE r.kind='projectReference' AND r.payload->>'key'<>${sourceKey} AND NOT EXISTS(
        SELECT FROM (${projects.sql}) allowed JOIN projects p ON p.id=allowed.id WHERE p.key=r.payload->>'key')
      UNION ALL SELECT 'UNMATCHED_EXTERNAL_ISSUE',r.payload->>'externalKey' FROM records r
      WHERE r.kind='link' AND r.payload->>'externalKey' IS NOT NULL AND NOT EXISTS (
        SELECT FROM projects p JOIN (${peer}) i ON i.project_id=p.id
        WHERE p.key=upper(split_part(r.payload->>'externalKey','-',1)) AND p.id<>${project}
          AND NOT p.archived AND i.number=(r.payload->>'target')::integer)
      UNION ALL SELECT 'UNMATCHED_LINK_TYPE',r.payload->>'name' FROM records r
      WHERE r.kind='link' AND NOT EXISTS(SELECT FROM issue_link_types t WHERE lower(t.name)=lower(r.payload->>'name')
        AND t.is_symmetric=(r.payload->>'is_symmetric')::boolean AND t.retired_at IS NULL)
      UNION ALL SELECT 'UNMATCHED_VERSION',v.name FROM values_to_map v WHERE v.kind IN ('version','versions')
        AND NOT EXISTS(SELECT FROM records r WHERE r.kind='version' AND r.payload->>'id'=v.id)
      UNION ALL SELECT 'UNMATCHED_VERSION',r.payload->>'version' FROM records r WHERE r.kind='versionLink'
        AND NOT EXISTS(SELECT FROM records v WHERE v.kind='version' AND v.payload->>'id'=r.payload->>'version')
      UNION ALL SELECT 'UNMATCHED_OPTION',v.name FROM values_to_map v WHERE v.kind IN ('select','radio','multiselect','checkboxes','cascade')
        AND NOT EXISTS (SELECT FROM context_choices c WHERE c.field=v.field AND c.id=v.id)
        AND NOT EXISTS (
          SELECT FROM fields f CROSS JOIN LATERAL jsonb_array_elements(f.options) old
          WHERE f.id::text=v.field AND old->>'id'=v.id AND (f.target_id IS NULL OR EXISTS (
            SELECT FROM jsonb_array_elements(f.target_options) target WHERE target->>'name'=old->>'name')))
    ) SELECT code,reference,count(*)::int AS count FROM failed GROUP BY code,reference ORDER BY code,reference`,args);
  return rows;
}
