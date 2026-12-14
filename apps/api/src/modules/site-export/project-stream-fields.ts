import type { SiteProjectImportPreview, SiteProjectStreamRecord } from '@taskcup/shared';
import type { PoolClient } from 'pg';

type Connection = Pick<PoolClient,'query'>;
type FieldRecord = {kind:'fieldDefinition'|'fieldContext';data:SiteProjectStreamRecord['data']};

export async function projectFieldCatalogue(client:Connection,projectId:string) {
  const {rows} = await client.query<FieldRecord>(`
    WITH types AS MATERIALIZED (SELECT id FROM issue_types WHERE project_id=$1 AND available),
    fields AS MATERIALIZED (
      SELECT f.* FROM customfield_definitions f WHERE EXISTS (
        SELECT FROM types t WHERE customfield_visible(f,$1,t.id))
    ), definitions AS (
      SELECT id,name,kind,description,renderer,options,
        CASE WHEN customfield_context_matches(project_ids,type_ids,$1,NULL) THEN
          ARRAY(SELECT t.id FROM types t WHERE t.id=ANY(f.type_ids) ORDER BY t.id)
        END AS "typeIds"
      FROM fields f
    ), contexts AS (
      SELECT c.field_id AS field,c.name,c.options,c.default_value AS "defaultValue",
        ARRAY(SELECT t.id FROM types t WHERE t.id=ANY(c.type_ids) ORDER BY t.id) AS "typeIds"
      FROM customfield_contexts c JOIN fields f ON f.id=c.field_id
      WHERE customfield_context_matches(c.project_ids,c.type_ids,$1,NULL)
    )
    SELECT kind,data FROM (
      SELECT 'fieldDefinition' AS kind,to_jsonb(d) AS data,0 AS priority,d.id AS field,d.name FROM definitions d
      UNION ALL SELECT 'fieldContext',to_jsonb(c),1,c.field,c.name FROM contexts c
    ) catalogue ORDER BY priority,field,name`,[projectId]);
  return rows;
}

type ContextConflict = SiteProjectImportPreview['conflicts'][number];

export async function archiveFieldContextConflicts(client:Connection,projectId:string,uploadId:string,mappedTypes:string[]) {
  const {rows} = await client.query<ContextConflict>(`
    WITH definitions AS MATERIALIZED (
      SELECT j.* FROM site_export_project_upload_records r
      CROSS JOIN LATERAL jsonb_to_record(r.record->'data') j(id uuid,name text,kind text,"typeIds" uuid[],options jsonb)
      WHERE r.upload_id=$2 AND r.record->>'kind'='fieldDefinition'
    ), contexts AS MATERIALIZED (
      SELECT r.position,j.* FROM site_export_project_upload_records r
      CROSS JOIN LATERAL jsonb_to_record(r.record->'data') j(field uuid,name text,"typeIds" uuid[],options jsonb,"defaultValue" jsonb)
      WHERE r.upload_id=$2 AND r.record->>'kind'='fieldContext'
    ), scoped AS (
      SELECT d.* FROM definitions d WHERE cardinality(d."typeIds")>0 OR EXISTS (SELECT FROM contexts c WHERE c.field=d.id)
    ), duplicate_options AS (
      SELECT field FROM (
        SELECT id AS field,options FROM definitions UNION ALL SELECT field,options FROM contexts
      ) scopes CROSS JOIN LATERAL jsonb_array_elements(options) option
      GROUP BY field,option->>'id' HAVING count(*)>1
    ), conflicts AS (
      SELECT coalesce(d.name,c.name) AS name FROM contexts c LEFT JOIN definitions d ON d.id=c.field
      WHERE d.id IS NULL OR NOT c."typeIds" <@ $3::uuid[] OR d."typeIds" IS NULL
        OR (c."defaultValue" IS NOT NULL AND d.kind IN ('user','users','group','groups','project','version','versions'))
        OR EXISTS(SELECT FROM contexts other WHERE other.field=c.field AND other.position<c.position AND (
          lower(other.name)=lower(c.name) OR cardinality(other."typeIds")=0 OR cardinality(c."typeIds")=0
          OR other."typeIds" && c."typeIds"))
      UNION SELECT d.name FROM scoped d WHERE NOT d."typeIds" <@ $3::uuid[]
      UNION SELECT d.name FROM definitions d JOIN duplicate_options o ON o.field=d.id
      UNION SELECT d.name FROM definitions d
      WHERE d."typeIds" IS NOT NULL AND EXISTS (
        SELECT FROM customfield_definitions f WHERE lower(f.name)=lower(d.name) AND customfield_applies(f,$1,NULL)
        AND (EXISTS (SELECT FROM scoped s WHERE s.id=d.id) OR cardinality(f.type_ids)>0 OR EXISTS (
          SELECT FROM customfield_contexts c WHERE c.field_id=f.id AND customfield_context_matches(c.project_ids,c.type_ids,$1,NULL)
        )))
    ) SELECT 'FIELD_CONTEXT_REFERENCE' AS code,name AS reference FROM conflicts ORDER BY name LIMIT 100`,
  [projectId,uploadId,mappedTypes]);
  return rows;
}

const definitions = `(SELECT j.* FROM transfer_records r CROSS JOIN LATERAL jsonb_to_record(r.payload) j(
  id uuid,name text,kind text,description text,renderer text,options jsonb,"typeIds" uuid[])
  WHERE r.kind='fieldDefinition')`;
const contexts = `(SELECT j.* FROM transfer_records r CROSS JOIN LATERAL jsonb_to_record(r.payload) j(
  field uuid,name text,options jsonb,"typeIds" uuid[],"defaultValue" jsonb)
  WHERE r.kind='fieldContext')`;
const mappedTypes = (alias:'d'|'c') => `ARRAY(SELECT m.destination FROM unnest(${alias}."typeIds") AS scope(type_id)
  JOIN transfer_refs m ON m.kind='typeId' AND m.source=scope.type_id ORDER BY m.destination)`;

export async function installProjectFields(client:Connection,projectId:string) {
  await client.query(`
    INSERT INTO transfer_refs SELECT 'field',d.id,coalesce(target.id,gen_random_uuid())
    FROM ${definitions} d LEFT JOIN LATERAL (
      SELECT f.id FROM customfield_definitions f WHERE f.name=d.name AND f.kind=d.kind
        AND customfield_applies(f,$1,NULL)
      ORDER BY (f.id=d.id) DESC,(f.owner_project_id=$1) DESC NULLS LAST,f.id LIMIT 1
    ) target ON true`,[projectId]);
  await client.query(`
    INSERT INTO customfield_definitions(id,owner_project_id,name,kind,description,renderer,options,type_ids)
    SELECT ref.destination,$1,d.name,d.kind,d.description,d.renderer,d.options,${mappedTypes('d')}
    FROM ${definitions} d JOIN transfer_refs ref ON ref.kind='field' AND ref.source=d.id
    WHERE NOT EXISTS (SELECT FROM customfield_definitions f WHERE f.id=ref.destination)`,[projectId]);
  await client.query(`
    INSERT INTO customfield_contexts(field_id,name,options,type_ids,default_value)
    SELECT ref.destination,c.name,c.options,${mappedTypes('c')},c."defaultValue"
    FROM ${contexts} c JOIN transfer_refs ref ON ref.kind='field' AND ref.source=c.field`);
  await client.query(`
    INSERT INTO transfer_refs
    SELECT 'option:'||a.id, (source_option.value->>'id')::uuid,(mapped.value->>'id')::uuid
    FROM ${definitions} a JOIN transfer_refs field ON field.kind='field' AND field.source=a.id
    JOIN customfield_definitions f ON f.id=field.destination
    CROSS JOIN LATERAL (SELECT CASE WHEN a."typeIds" IS NULL THEN customfield_options(f,$1,NULL)
      ELSE f.options END AS options) destination
    CROSS JOIN LATERAL jsonb_array_elements(a.options) source_option(value)
    LEFT JOIN LATERAL (SELECT option->>'name' AS name FROM jsonb_array_elements(a.options) option
      WHERE option->>'id'=source_option.value->>'parentId') parent ON true
    CROSS JOIN LATERAL (
      SELECT option AS value FROM jsonb_array_elements(destination.options) option
      LEFT JOIN LATERAL (SELECT p->>'name' AS name FROM jsonb_array_elements(destination.options) p
        WHERE p->>'id'=option->>'parentId') target_parent ON true
      WHERE option->>'name'=source_option.value->>'name' AND target_parent.name IS NOT DISTINCT FROM parent.name
      ORDER BY (option->>'id'=source_option.value->>'id') DESC,option->>'id' LIMIT 1
    ) mapped ON CONFLICT DO NOTHING`,[projectId]);
  await client.query(`
    INSERT INTO transfer_refs SELECT 'option:'||c.field,option.id,option.id
    FROM ${contexts} c CROSS JOIN LATERAL jsonb_to_recordset(c.options) option(id uuid)
    ON CONFLICT DO NOTHING`);
}
