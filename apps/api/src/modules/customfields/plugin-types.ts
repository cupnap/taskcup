import {Database, notFound, parse} from '../../core';
import {queryPage} from '../../core/pagination';
import {installedPluginFieldTypeSchema, pageSchema, type PluginFieldTypeRef, type PluginFieldType} from '@taskcup/shared';
import type {IssueConnection} from '../issues';

const declarations = `FROM plugin_installations p
  JOIN users u ON u.id=p.account_id AND u.active
  CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'fieldTypes') AS declaration
  WHERE p.enabled AND p.error_code IS NULL`;

const scope = `(p.project_ids IS NULL OR (cardinality($1::uuid[])>0 AND p.project_ids @> $1::uuid[]))
  AND NOT EXISTS(SELECT FROM policy_app_blocked(p) blocked
    WHERE cardinality($1::uuid[])=0 OR blocked=ANY($1::uuid[]))`;

export async function pluginFieldTypes(db:Database,projects:string[],query:unknown) {
  return queryPage<{pluginKey:string;key:string;descriptor:PluginFieldType}>(db,{
    sql:`SELECT p.key AS "pluginKey",declaration->>'key' AS key,
      declaration||jsonb_build_object('pluginKey',p.key) AS descriptor
      ${declarations} AND ${scope}`,
    values:[projects],
  },parse(pageSchema,query),{keys:[{column:'pluginKey'}],id:{column:'key'}}).then(page=>({
    ...page,
    items:page.items.map(({descriptor})=>parse(installedPluginFieldTypeSchema,descriptor)),
  }));
}

export async function requirePluginFieldType(client:IssueConnection,ref:PluginFieldTypeRef,projects:string[]) {
  const {rows:[row]}=await client.query<{descriptor:unknown}>(`
    SELECT declaration || jsonb_build_object('pluginKey',p.key) AS descriptor
    ${declarations} AND p.key=$2 AND declaration->>'key'=$3
    AND ${scope}
    FOR SHARE OF p,u`,[projects,ref.pluginKey,ref.key]);
  if (!row) throw notFound();
  return parse(installedPluginFieldTypeSchema,row.descriptor);
}
