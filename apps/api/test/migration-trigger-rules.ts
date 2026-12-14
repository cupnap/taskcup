import {readdirSync, readFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {dynamicName, dynamicSql, rawDynamic} from '../../../docker/migration-sql-dynamic.mjs';
import {closingDelimiter, hasWords, isIdentifier, splitSql, sqlName, sqlTokens, symbol} from '../../../docker/migration-sql-tokens.mjs';

export type MigrationFile = {name: string; sql: string};

export function migrationFiles(root: string): MigrationFile[] {
  return readdirSync(root, {withFileTypes: true}).filter(entry => entry.isDirectory())
    .flatMap(entry => readdirSync(join(root, entry.name)).filter(file => file.endsWith('.sql')).map(file => join(root, entry.name, file)))
    .sort((a, b) => basename(a).localeCompare(basename(b)))
    .map(file => ({name: basename(file), sql: readFileSync(file, 'utf8')}));
}

type SqlToken = {kind: string; value: string; line: number};
type SqlName = {parts: string[]; name: string; end: number};
type Definition = {name: SqlName; file: string; body: SqlToken[]; trigger: boolean; kind: 'routine' | 'view'};

const permissionPrefixes = ['permission_', 'issue_security_', 'project_issue_security_', 'directory_global_grant'];
const permissionTables = new Set([
  'project_members', 'team_members', 'query_group_members', 'sso_synced_members', 'directory_sync_group_closure',
  'directory_sync_group_edges', 'directory_sync_groups', 'directory_group_administrators', 'directory_policy', 'policy_guests',
  'sso_group_maps', 'sso_required_groups',
]);
const permissionColumns = new Set(['sysadmin', 'permission_scheme_id']);
const qualifiedParts = ({parts}: SqlName) => parts.length === 1 ? ['public', ...parts] : parts;
const qualifiedKey = (name: SqlName) => JSON.stringify(qualifiedParts(name));

function wordsAt(tokens: SqlToken[], phrase: string, start = 0) {
  return tokens.findIndex((_, index) => index >= start && hasWords(tokens, index, phrase));
}

function definitions(files: readonly MigrationFile[]) {
  const routines = new Map<string, Definition>();
  const views = new Map<string, Definition>();
  for (const {name: file, sql} of files) {
    for (const tokens of splitSql(sqlTokens(sql), ';') as SqlToken[][]) {
      const replacement = hasWords(tokens, 1, 'or replace');
      const materialized = hasWords(tokens, Number(replacement) * 2 + 1, 'materialized');
      const at = 1 + Number(replacement) * 2 + Number(materialized);
      const isView = hasWords(tokens, at, 'view');
      const isRoutine = ['function', 'procedure', 'routine'].some(kind => hasWords(tokens, at, kind));
      if (!isView && !isRoutine) continue;
      const map = isView ? views : routines;
      const start = at + 1 + (hasWords(tokens, at + 1, 'if exists') ? 2 : 0);
      if (hasWords(tokens, 0, 'drop')) {
        for (const target of splitSql(tokens.slice(start), ',') as SqlToken[][]) {
          const name: SqlName | undefined = sqlName(target, 0);
          if (name) map.delete(qualifiedKey(name));
        }
        continue;
      }
      const name: SqlName | undefined = sqlName(tokens, start);
      if (!name) continue;
      if (hasWords(tokens, 0, 'alter')) {
        const rename = wordsAt(tokens, 'rename to', name.end);
        if (rename < 0) continue;
        const old = map.get(qualifiedKey(name));
        const newName: SqlName | undefined = sqlName(tokens, rename + 2);
        if (!newName || !old) continue;
        const renamed = {...newName, parts: [...name.parts.slice(0, -1), newName.name]};
        map.delete(qualifiedKey(name));
        map.set(qualifiedKey(renamed), {...old, name: renamed});
        continue;
      }
      if (!hasWords(tokens, 0, 'create')) continue;
      if (isView) {
        const as = wordsAt(tokens, 'as', name.end);
        if (as >= 0) map.set(qualifiedKey(name), {name, file, body: tokens.slice(as + 1), trigger: false, kind: 'view'});
        continue;
      }
      if (!symbol(tokens, name.end, '(')) continue;
      const argsEnd: number = closingDelimiter(tokens, name.end);
      const as = wordsAt(tokens, 'as', argsEnd + 1);
      const quotedBody = tokens[as + 1];
      const atomic = wordsAt(tokens, 'begin atomic', argsEnd + 1);
      const returnExpression = wordsAt(tokens, 'return', argsEnd + 1);
      const body: SqlToken[] = as >= 0 && quotedBody && ['body', 'string'].includes(quotedBody.kind)
        ? sqlTokens(quotedBody.value, quotedBody.line)
        : atomic >= 0 ? tokens.slice(atomic + 2, -1) : returnExpression >= 0 ? tokens.slice(returnExpression + 1) : [];
      const returnsAt = wordsAt(tokens, 'returns', argsEnd + 1);
      const returnType: SqlName | undefined = returnsAt < 0 ? undefined : sqlName(tokens, returnsAt + 1);
      const trigger = argsEnd === name.end + 1 && returnType?.name === 'trigger';
      map.set(qualifiedKey(name), {name, file, body, trigger, kind: 'routine'});
    }
  }
  return [...routines.values(), ...views.values()];
}

const executionModifiers = new Set(['into', 'using']);
const controlWords = new Set(['declare', 'begin', 'then', 'else', 'loop']);

function executionEnd(tokens: SqlToken[], start: number) {
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens, index, '(') || symbol(tokens, index, '[')) index = closingDelimiter(tokens, index);
    else if (tokens[index]?.kind === 'word' && executionModifiers.has(tokens[index]!.value)) return index;
  }
  return tokens.length;
}

function possibleSql(tokens: SqlToken[], variables: Map<string, Set<string>>) {
  let inputs = [new Map<string, string>()];
  for (const name of new Set(tokens.filter(isIdentifier).map(token => token.value))) {
    const values = variables.get(name);
    if (!values) continue;
    if (inputs.length * values.size > 32) return [rawDynamic];
    inputs = inputs.flatMap(prior => [...values].map(value => new Map(prior).set(name, value)));
  }
  return inputs.map(input => dynamicSql(tokens, input) as string);
}

function collectDynamicSql(tokens: SqlToken[]) {
  const statements = splitSql(tokens, ';') as SqlToken[][];
  const variables = new Map<string, Set<string>>();
  const expressions: SqlToken[][] = [];
  for (const statement of statements) {
    const assignment = statement.findIndex((_, index) => symbol(statement, index, ':='));
    if (assignment >= 0) {
      // PL/pgSQL statements can start with control-flow words or a variable declaration.
      const prefix = statement.slice(0, assignment);
      const start = prefix.reduce((offset, token, index) =>
        token.kind === 'word' && controlWords.has(token.value) ? index + 1 : offset, 0);
      const variable = prefix[start];
      if (variable && isIdentifier(variable)) {
        const values = variables.get(variable.value) ?? new Set<string>();
        for (const value of possibleSql(statement.slice(assignment + 1), variables)) values.add(value);
        variables.set(variable.value, values);
      }
    }
    const execute = wordsAt(statement, 'execute');
    if (execute >= 0) expressions.push(statement.slice(execute + 1, executionEnd(statement, execute + 1)));
  }
  return expressions.flatMap(expression => possibleSql(expression, variables));
}

const relationWords = new Set(['from', 'join', 'into', 'update', 'table', 'using', 'truncate']);

function fixedIssueUpdate(tokens: SqlToken[]) {
  // The participation trigger substitutes the name of a column of the updated issue.
  // With no relation-bearing clauses, a quoted identifier can only name that row's column.
  return hasWords(tokens, 0, 'update issues set') &&
    tokens.every((token, index) => !['select', 'with'].some(word => hasWords(tokens, index, word)) &&
      !(token.kind === 'word' && relationWords.has(token.value) && index !== 0) &&
      !(token.value.includes(dynamicName) && symbol(tokens, index + 1, '(')));
}

function references(tokens: SqlToken[], routines: Map<string, Definition[]>, views: Map<string, Definition[]>) {
  const links = new Set<Definition>();
  let direct = false;
  for (let index = 0; index < tokens.length; index++) {
    if (symbol(tokens, index - 1, '.')) continue;
    const name: SqlName | undefined = sqlName(tokens, index);
    if (!name) continue;
    const call = symbol(tokens, name.end, '(');
    const base = name.name.toLowerCase();
    direct ||= permissionTables.has(base) || permissionColumns.has(base) ||
      permissionPrefixes.some(prefix => base.startsWith(prefix));
    direct ||= name.parts.some(part => part.includes(dynamicName)) && !fixedIssueUpdate(tokens);
    for (const candidate of (call ? routines : views).get(name.name) ?? []) {
      if (name.parts.length === 1 || qualifiedKey(name) === qualifiedKey(candidate.name))
        links.add(candidate);
    }
    index = name.end - 1;
  }
  return {direct, links};
}

// Read dependencies transitively through routines, procedures and views.
export function accessReaders(files: readonly MigrationFile[]) {
  const defined = definitions(files);
  const routines = new Map<string, Definition[]>();
  const views = new Map<string, Definition[]>();
  for (const definition of defined) {
    const map = definition.kind === 'routine' ? routines : views;
    const list = map.get(definition.name.name) ?? [];
    list.push(definition);
    map.set(definition.name.name, list);
  }
  const readers = new Set<Definition>();
  const dependencies = new Map<Definition, Set<Definition>>();
  for (const definition of defined) {
    const {direct, links} = references(definition.body, routines, views);
    if (direct) readers.add(definition);
    for (const sql of collectDynamicSql(definition.body)) {
      if (sql.includes(rawDynamic)) {
        readers.add(definition);
        continue;
      }
      const dynamic = references(sqlTokens(sql), routines, views);
      if (dynamic.direct) readers.add(definition);
      for (const link of dynamic.links) links.add(link);
    }
    dependencies.set(definition, links);
  }
  for (let grown = true; grown;) {
    grown = false;
    for (const [definition, links] of dependencies) {
      if (readers.has(definition) || ![...links].some(link => readers.has(link))) continue;
      readers.add(definition);
      grown = true;
    }
  }
  const label = ({name}: Definition) => name.parts[0] === 'public' ? name.parts.slice(1).join('.') : name.parts.join('.');
  const triggers = defined.filter(definition => definition.trigger).map(definition => [label(definition), definition] as const);
  return {readers: new Set([...readers].map(label)), triggers};
}
