import type {PoolClient} from 'pg';
import {ApiError} from '../../core';
import {queryFieldAt, type QueryFieldCatalog} from './fields';
import {parseTql, type Expression, type Token} from './parser';

const explicitField = /^cf\[[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\]$/i;
const explicitId = (field: string) => explicitField.test(field) ? field.slice(3,-1).toLowerCase() : undefined;

function collectFields(expression: Expression, fields: Token[]) {
  if (expression.kind === 'predicate') fields.push(expression.field);
  else if (expression.kind === 'not') collectFields(expression.child,fields);
  else for (const child of expression.children) collectFields(child,fields);
}

function queryTokens(query: string) {
  const parsed = parseTql(query);
  const fields = parsed.order.map(({field}) => field);
  if (parsed.where) collectFields(parsed.where,fields);
  return fields;
}

export function storedFieldTokens(query: string | null, columns: readonly string[]) {
  const fields = query === null ? [] : queryTokens(query);
  const ids = [...columns,...fields.map(field => field.text)].flatMap(field => explicitId(field) ?? []);
  const names = fields.filter(({kind}) => kind === 'string').map(({text}) => text.toLowerCase());
  return {ids:[...new Set(ids)],names:[...new Set(names)]};
}

export type StoredQueryBinding = {id:string;name:string;projectIds:string[];named:boolean};

export function storedQueryBindings(catalog: QueryFieldCatalog, query?: string, columns: readonly string[] = []) {
  const fields = [...(query === undefined ? [] : queryTokens(query)),
    ...columns.map(text => ({text,kind:'word' as const}))];
  return fields.flatMap(({kind,text}) => {
    const resolved = queryFieldAt(catalog,text,kind === 'string');
    return (resolved?.customFieldBindings?.() ?? []).map(binding => ({...binding,named:resolved?.quoted === true}));
  });
}

// Validation uses the search snapshot. Recheck the particular definitions
// after locking the rows so concurrent rename, narrowing and deletion cannot
// commit a query that was only valid against an earlier configuration.
export async function lockStoredQueryFields(
  client: Pick<PoolClient,'query'>,
  fields: readonly StoredQueryBinding[],
  references: readonly string[] = [],
) {
  const ids = [...new Set([...fields.map(({id}) => id), ...references.flatMap(field => explicitId(field) ?? [])])];
  if (!ids.length) return;
  const {rows} = await client.query<{id:string;name:string;projectIds:string[]}>(`
    SELECT id,name,project_ids AS "projectIds" FROM customfield_definitions
    WHERE id=ANY($1::uuid[]) AND kind<>'hidden-switch' ORDER BY id FOR SHARE`,[ids]);
  if (rows.length !== ids.length) throw new ApiError(404,'NOT_FOUND','Referenced custom field not found');
  const byId = new Map(rows.map(row => [row.id,row]));
  if (fields.some(({id,name,named,projectIds}) => {
    const current = byId.get(id)!;
    return (named && current.name.toLowerCase() !== name.toLowerCase()) ||
      JSON.stringify(projectIds) !== JSON.stringify(current.projectIds);
  })) throw new ApiError(409,'CONFLICT','Referenced custom field configuration changed');
  if ((await client.query(`SELECT FROM customfield_transfers
    WHERE field_id=ANY($1::uuid[]) AND delete_field AND state<>'completed' LIMIT 1`,[ids])).rowCount)
    throw new ApiError(409,'CUSTOMFIELD_IN_USE','A referenced custom field is being deleted');
}
