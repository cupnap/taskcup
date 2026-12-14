import type {Pool,PoolClient} from 'pg';
import {ApiError} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {activeDirectoryCount,reserveDeactivations} from './deactivation-budget';
import {groupColumns,userColumns,type GroupRecord,type ProvisionedMember,type UserRecord} from './records';
import {groupDocument,listDocument,select,userDocument,type Related,type Selection} from './scim-document';
import {orderBy,scimFilter} from './scim-filter';
import {invalid,listInput,pageSize,read,refs,type Resource} from './scim-schemas';

type Connection = Pick<Pool,'query'>|Pick<PoolClient,'query'>;
export type Source = {id:string;max_deactivation_percent:number};

export async function scimSource(query:Connection,owner:string,lock=false) {
  const {rows:[source]} = await query.query<Source>(`SELECT id,max_deactivation_percent
    FROM directory_sync_sources WHERE provider='scim' AND enabled AND service_account_id=$1${lock?' FOR UPDATE':''}`,[owner]);
  if (!source) throw new ApiError(403,'FORBIDDEN','The credential is not assigned to an enabled SCIM directory');
  return source;
}

export async function scimUsername(client:PoolClient,source:string,name:string,id:string|null) {
  const existing = await client.query(`SELECT FROM directory_sync_users d JOIN users r ON r.id=d.user_id
    WHERE d.source_id=$1 AND d.removed_at IS NULL AND r.deleted_at IS NULL AND d.user_id IS DISTINCT FROM $3
      AND lower(coalesce(d.profile->>'userName',r.email))=lower($2)`,[source,name,id]);
  if (existing.rowCount) throw invalid('uniqueness','A directory resource already uses this name',409);
}

export async function guardDeactivation(client:PoolClient,source:Source,ids:string[]) {
  if (ids.length && !await reserveDeactivations(client,source,ids,await activeDirectoryCount(client,source.id),1))
    throw new ApiError(409,'DIRECTORY_DEACTIVATION_LIMIT','The directory deactivation limit has been reached');
}

export async function groupProductUsers(client:PoolClient,groupId:string) {
  // Removing a membership can affect product grants on this group or any ancestor.
  const {rows} = await client.query<{id:string}>(`
    WITH ancestors AS (
      SELECT $1::uuid AS id UNION SELECT parent_id FROM directory_sync_group_closure WHERE child_id=$1
    ), grants AS MATERIALIZED (
      SELECT FROM directory_policy WHERE product_access_required AND (
        EXISTS(SELECT FROM permission_groups g JOIN ancestors a ON a.id=g.id WHERE g.directory_product_access)
        OR EXISTS(SELECT FROM directory_global_grant_groups g JOIN ancestors a ON a.id=g.group_id
          WHERE g.action='permission-directory.product.admin')
      )
    )
    SELECT u.id FROM grants CROSS JOIN permission_effective_group_members m JOIN users u ON u.id=m.user_id
    WHERE m.group_id=$1 AND ${admittedAccount('u')} AND NOT u.sysadmin AND NOT u.service_account`,[groupId]);
  return rows.map(row=>row.id);
}

export async function lostProductUsers(client:PoolClient,ids:string[]) {
  if (!ids.length) return [];
  const {rows} = await client.query<{id:string}>(`SELECT u.id FROM users u WHERE u.id=ANY($1::uuid[])
    AND NOT directory_product_allowed(u)`,[ids]);
  return rows.map(row=>row.id);
}

export async function scimMembers(client:Connection,source:string,input:unknown):Promise<ProvisionedMember[]> {
  const members = read(refs,input);
  if (!members.length) return [];
  const {rows} = await client.query<ProvisionedMember>(`SELECT d.user_id id,'User' AS type
    FROM directory_sync_users d JOIN users u ON u.id=d.user_id
    WHERE d.source_id=$1 AND d.user_id=ANY($2::uuid[]) AND d.removed_at IS NULL AND u.deleted_at IS NULL
      AND u.deletion_at IS NULL AND NOT u.sysadmin
    UNION ALL SELECT group_id,'Group' FROM directory_sync_groups WHERE source_id=$1 AND group_id=ANY($2::uuid[])`,
  [source,members.map(member=>member.value)]);
  const byId = new Map(rows.map(row=>[row.id,row]));
  return members.map(member=>{
    const found = byId.get(member.value);
    if (!found || member.type && found.type!==member.type)
      throw invalid('invalidValue','A SCIM member is not available in this directory');
    return found;
  });
}

async function related(query:Connection,source:string,ids:string[],resource:Resource) {
  const links = resource==='User'
    ? `SELECT ids.id,groups.group_id AS value,groups.name AS display,
       CASE WHEN m.group_id IS NULL THEN 'indirect' ELSE 'direct' END AS type
       FROM unnest($2::uuid[]) ids(id) CROSS JOIN LATERAL (
         SELECT d.group_id,g.name FROM permission_effective_groups(ids.id) effective
         JOIN directory_sync_groups d USING(group_id) JOIN permission_groups g ON g.id=d.group_id WHERE d.source_id=$1
       ) groups LEFT JOIN permission_group_members m ON m.group_id=groups.group_id AND m.user_id=ids.id`
    : `SELECT m.group_id AS id,m.user_id AS value,u.name AS display,'User' AS type FROM permission_group_members m
       JOIN directory_sync_users d ON d.user_id=m.user_id AND d.source_id=$1 AND d.removed_at IS NULL
       JOIN users u ON u.id=m.user_id AND u.deleted_at IS NULL AND u.deletion_at IS NULL
       WHERE m.group_id=ANY($2::uuid[])
       UNION ALL SELECT e.parent_id,e.child_id,g.name,'Group' FROM directory_sync_group_edges e
       JOIN directory_sync_groups d ON d.group_id=e.child_id AND d.source_id=$1
       JOIN permission_groups g ON g.id=e.child_id WHERE e.parent_id=ANY($2::uuid[])`;
  const {rows} = await query.query<Related&{id:string}>(`${links} ORDER BY id,value`,[source,ids]);
  const map = new Map<string,Related[]>();
  for (const {id,...row} of rows) {
    let list = map.get(id);
    if (!list) {
      list = [];
      map.set(id,list);
    }
    list.push(row);
  }
  return map;
}

export async function readScimResource(query:Connection,source:string,resource:Resource,row:UserRecord|GroupRecord,selection:Selection) {
  const members = (await related(query,source,[row.id],resource)).get(row.id);
  return select(selection)('email' in row?userDocument(row,members):groupDocument(row,members));
}

type PageRow = (UserRecord|GroupRecord)&{total:number};
export async function listScimResources(query:Connection,source:string,resource:Resource,input:unknown) {
  const params = read(listInput,input);
  const project = select(params);
  const filterValues:unknown[] = [source];
  const filter = scimFilter(resource,params.filter,filterValues);
  const sort = orderBy(resource,params.sortBy);
  const direction = params.sortOrder==='descending'?'DESC':'ASC';
  const table = resource==='User'
    ? `FROM users r JOIN directory_sync_users d ON d.user_id=r.id
       WHERE d.source_id=$1 AND d.removed_at IS NULL AND r.deleted_at IS NULL AND r.deletion_at IS NULL`
    : `FROM permission_groups r JOIN directory_sync_groups d ON d.group_id=r.id WHERE d.source_id=$1`;
  const data = (resource==='User'?userColumns.replace(/\bu\./g,'r.'):groupColumns.replace(/\bg\./g,'r.'));
  const start = Math.max(params.startIndex??1,1);
  const count = Math.min(Math.max(params.count??pageSize,0),pageSize);
  const begin = '$'+filterValues.push(start);
  const end = '$'+filterValues.push(start+count);
  const {rows} = await query.query<PageRow>(`
    WITH filtered AS MATERIALIZED (SELECT ${data},${sort} AS sorting ${table} AND (${filter})),
    ranked AS (
      SELECT *,row_number() OVER (ORDER BY sorting ${direction} NULLS LAST,id) AS position FROM filtered
    )
    SELECT totals.total,ranked.* FROM (SELECT count(*)::int AS total FROM filtered) totals
    LEFT JOIN ranked ON ranked.position>=${begin}::bigint AND ranked.position<${end}::bigint
    ORDER BY ranked.position`,filterValues);
  const ids = rows.flatMap(row=>row.id?[row.id]:[]);
  if (!ids.length) return listDocument([],rows[0]?.total??0,start);
  const links = await related(query,source,ids,resource);
  return listDocument(rows.map(row=>{
    const children = links.get(row.id);
    return project('email' in row?userDocument(row,children):groupDocument(row,children));
  }),rows[0]?.total??0,start);
}
