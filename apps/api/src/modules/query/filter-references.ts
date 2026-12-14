import {type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {invalid} from './errors';
import {queryFieldAt, type QueryFieldCatalog} from './fields';
import {readableFilterSharing} from './filter-sharing';
import {predicateSpan, predicates} from './jql-text';
import {parseTql} from './parser';

const maxDepth = 5;
const operators = new Set(['=', '!=', 'IN', 'NOT IN']);
const mention = /\bfilter\b/i;

export type FilterReference = {id: string; name: string; q: string};

export function usesQueryIndex(query: string, catalog: QueryFieldCatalog) {
  return query.includes('~') && predicates(parseTql(query).where).some(({field, operator}) =>
    (operator === '~' || operator === '!~') && queryFieldAt(catalog, field.text, field.kind === 'string')?.search !== undefined);
}

export async function readableFilterReferences(client: PoolClient, access: AccessService, actor: Actor, names: readonly string[]) {
  const unique = [...new Set(names.map(name => name.toLowerCase()))];
  if (!unique.length) return [];
  const share = readableFilterSharing(access, actor, 'f');
  const param = '$' + share.values.push(unique);
  const {rows} = await client.query<FilterReference>(
    `SELECT f.id,f.name,f.q FROM query_saved_filters f
      WHERE (lower(f.name)=ANY(${param}::text[]) OR f.id::text=ANY(${param}::text[])) AND ${share.predicate}`,
    share.values,
  );
  return rows;
}

function matching(rows: readonly FilterReference[], text: string) {
  const key = text.toLowerCase();
  const byId = rows.filter(({id}) => id === key);
  if (byId.length) return byId;
  return rows.filter(({name}) => name.toLowerCase() === key);
}

export async function expandFilterReferences(client: PoolClient, access: AccessService, actor: Actor,
  query: string, catalog: QueryFieldCatalog, depth = 0, path: readonly string[] = [],
): Promise<string> {
  if (!mention.test(query)) return query;
  const ast = parseTql(query);
  const references = predicates(ast.where).filter(({field}) =>
    field.kind === 'word' && field.text.toLowerCase() === 'filter' && !queryFieldAt(catalog, field.text, false));
  if (!references.length) return query;
  if (depth >= maxDepth) invalid(query, references[0]!.field.offset, 'depth');
  for (const reference of references) {
    if (!operators.has(reference.operator)) invalid(query, reference.field.offset, 'fieldOperator');
    for (const operand of reference.values) if (operand.args) invalid(query, operand.token.offset, 'fieldFunction');
  }
  const names = references.flatMap(({values}) => values.map(({token}) => token.text));
  const rows = await readableFilterReferences(client, access, actor, names);
  const replacements: {start: number; end: number; text: string}[] = [];
  const expansions = new Map<string, string>();
  for (const reference of references) {
    const parts: string[] = [];
    for (const {token} of reference.values) {
      const found = matching(rows, token.text);
      if (found.length !== 1) invalid(query, token.offset, 'unknownValue', token.text);
      const [filter] = found as [FilterReference];
      if (path.includes(filter.id)) invalid(query, token.offset, 'depth');
      let text = expansions.get(filter.id);
      if (text === undefined) {
        const body = filter.q.slice(0, parseTql(filter.q).orderOffset).trim();
        text = await expandFilterReferences(client, access, actor, body, catalog, depth + 1, [...path, filter.id]);
        expansions.set(filter.id, text);
      }
      parts.push('(' + (text || 'project IS NOT EMPTY') + ')');
    }
    const negative = reference.operator === '!=' || reference.operator === 'NOT IN';
    const joined = parts.length > 1 ? '(' + parts.join(' OR ') + ')' : parts[0]!;
    replacements.push({...predicateSpan(query, reference), text: negative ? 'NOT ' + joined : joined});
  }
  for (const {start, end, text} of replacements.sort((a, b) => b.start - a.start))
    query = query.slice(0, start) + text + query.slice(end);
  return query;
}

