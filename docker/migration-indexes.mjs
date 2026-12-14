import {createHash} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {concurrentIndexSteps} from '../apps/api/src/concurrent-migration.cjs';
import {closingDelimiter, hasWords, isIdentifier, splitSql, sqlTokens, symbol} from './migration-sql-tokens.mjs';

const hot = new Set([
  'issues', 'comments', 'issue_comments', 'issue_history', 'issue_links', 'issue_attachments',
  'worklogs', 'worklog_entries', 'worklog_estimates', 'worklog_subtask_totals', 'worklog_tombstones',
  'outbox', 'outbox_events', 'outbox_claims', 'outbox_dead_letters', 'notifications', 'audit_entries',
  'webhook_deliveries', 'mail_delivery', 'vcs_deliveries', 'chat_deliveries', 'board_sprint_history',
  'customfield_values', 'query_documents', 'query_comment_activity',
]);
const table = String.raw`(?:only\s+)?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\b`;
const createTable = new RegExp(String.raw`\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?`+table,'i');
const createIndex = new RegExp(String.raw`\bcreate\s+(?:unique\s+)?index\s+(?:(concurrently)\s+)?(?:[a-z_][a-z0-9_]*\s+|if\s+not\s+exists\s+[a-z_][a-z0-9_]*\s+)?on\s+`+table,'i');
const standaloneIndex = /^\s*create\s+(?:unique\s+)?index\s+concurrently\s+if\s+not\s+exists\s+[a-z_][a-z0-9_]*\s+on\s/i;
// A build on a large table gets a dedicated migration.
const runnableConcurrent = /^CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS ([a-z][a-z0-9_]*) ON [^;]+;\s*$/;
const alterTable = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?`+table,'i');
const addColumn = /\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(?!constraint\b|check\b|foreign\b|primary\b|unique\b|exclude\b)([a-z_]\w*)\s+(.+?)(?=,\s*(?:add|alter|drop|validate|rename)\s|$)/gis;
const volatileDefault = /\bdefault\b[^;]*?\b(?:nextval|setval|clock_timestamp|timeofday|random|gen_random_uuid|uuidv4|uuidv7|uuid_generate_v[14](?:mc)?|pg_current_xact_id|txid_current)\s*\(/i;
const idColumn = /\bgenerated\s+(?:always|by\s+default)\s+as\s+identity\b/i;
const triggerTable = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\b[\s\S]*?\bon\s+`+table+String.raw`[\s\S]*\breferencing\b`,'i');

function dropsOnly(sql, filename) {
  try { return concurrentIndexSteps(sql,filename).every(step => !step.index); }
  catch { return false; }
}

function firstFrom(tokens, start) {
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens,index,'(') || symbol(tokens,index,'[')) index = closingDelimiter(tokens,index);
    else if (hasWords(tokens,index,'from') && !hasWords(tokens,index-2,'is distinct') &&
        !hasWords(tokens,index-3,'is not distinct')) return index;
    else if (symbol(tokens,index,';') || symbol(tokens,index,')')) break;
  }
}

function fullTransitionJoin(sql, trigger) {
  const old = /\bold table as ([a-z][a-z0-9_]*)\b/.exec(trigger)?.[1];
  const fresh = /\bnew table as ([a-z][a-z0-9_]*)\b/.exec(trigger)?.[1];
  const routine = /\bexecute function ([a-z][a-z0-9_]*)\(\)/.exec(trigger)?.[1];
  if (!old || !fresh || !routine) return false;
  const definitions = splitSql(sqlTokens(sql),';').filter(tokens =>
    hasWords(tokens,0,'create function '+routine) || hasWords(tokens,0,'create or replace function '+routine));
  if (definitions.length !== 1) return false;
  const body = sqlTokens(definitions[0].find(token => token.kind==='body')?.value ?? '');
  if (body.some((_,index) => hasWords(body,index,'execute'))) return false;
  const relations = body.flatMap((token,index) =>
    isIdentifier(token) && [old,fresh].includes(token.value) ? [index] : []);
  const [before,after] = relations;
  if (relations.length !== 2 || body[before].value !== old || body[after].value !== fresh) return false;
  const from = before-1;
  const using = after+2;
  if (!hasWords(body,from,'from') || !isIdentifier(body[before+1]) ||
      !hasWords(body,before+2,'full join') || after !== before+4 || !isIdentifier(body[after+1]) ||
      !hasWords(body,using,'using') || !symbol(body,using+1,'(') ||
      !hasWords(body,using+2,'id') || !symbol(body,using+3,')')) return false;

  // Filters can reduce a FULL JOIN to an inner join, including through an inlined CTE.
  // Require the unfiltered join to end a PERFORM or a materialized SELECT.
  const end = using+4;
  return body.some((_,index) => index < from && (
    (hasWords(body,index,'perform') && (hasWords(body,index-1,'begin') || symbol(body,index-1,';')) &&
      firstFrom(body,index+1) === from && symbol(body,end,';')) ||
    (hasWords(body,index,'as materialized') && symbol(body,index+2,'(') && hasWords(body,index+3,'select') &&
      firstFrom(body,index+4) === from && closingDelimiter(body,index+2) === end)
  ));
}

function stripped(sql) {
  // Mask comments and SQL literals before splitting statements. Quoted identifiers
  // and static DDL inside a procedural block still participate in the check.
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"[a-z_][a-z0-9_]*"|\$[a-z_]*\$/gi, token=>{
    if (token.startsWith('"')) return token.slice(1,-1);
    if (token.startsWith("'")) return "''";
    return ' ';
  }).toLowerCase();
}

// The runner executes each concurrent step outside a transaction.
export function migrationViolations(sql, filename) {
  const created = new Set();
  const violations = [];
  const statements = stripped(sql).split(';').filter(statement => statement.trim());
  if (filename.endsWith('_concurrent.sql') && !runnableConcurrent.test(sql) && !dropsOnly(sql,filename))
    violations.push({message:'A _concurrent.sql migration must contain one guarded concurrent index build or only guarded concurrent drops',statement:sql});
  for (const statement of statements) {
    const newTable = createTable.exec(statement)?.[1];
    if (newTable) created.add(newTable);
    const index = createIndex.exec(statement);
    const indexedTable = index?.[2];
    const addTo = alterTable.exec(statement)?.[1];
    if (indexedTable && hot.has(indexedTable) && !created.has(indexedTable) && (!index[1] ||
        !filename.endsWith('_concurrent.sql') || statements.length !== 1 || !standaloneIndex.test(statement)))
      violations.push({message:'Build indexes on '+indexedTable+
        ' with CREATE INDEX CONCURRENTLY IF NOT EXISTS as the only statement of a _concurrent.sql migration',statement});
    // Transition tables carry no statistics, so joining the old and new rows of a hot table
    // can plan a nested loop that turns a large update quadratic.
    const triggered = triggerTable.exec(statement)?.[1];
    if (triggered && hot.has(triggered) && /\bold\s+table\b/.test(statement) && /\bnew\s+table\b/.test(statement) && !fullTransitionJoin(sql,statement))
      violations.push({message:'A statement trigger on '+triggered+' must not reference both OLD TABLE and NEW TABLE',statement});
    if (!addTo || !hot.has(addTo) || created.has(addTo)) continue;
    for (const [,column,definition] of statement.matchAll(addColumn)) {
      if (idColumn.test(definition) || volatileDefault.test(definition))
        violations.push({message:'Add '+addTo+'.'+column+' without a rewriting default, set its default separately and backfill in batches',statement});
    }
  }
  return violations;
}

export const migrationsRoot = fileURLToPath(new URL('../apps/api/migrations',import.meta.url));

export async function checkMigrations(root = migrationsRoot) {
  const unsafe = new Map();
  for (const group of (await readdir(root)).sort()) {
    const folder = join(root,group);
    for (const name of (await readdir(folder)).sort()) {
      const violations = migrationViolations(await readFile(join(folder,name),'utf8'),name);
      if (!violations.length) continue;
      const hash = createHash('sha256');
      for (const {statement} of violations) hash.update(statement.replace(/\s+/g,' ').trim()).update('\0');
      unsafe.set(name,{fingerprint:hash.digest('hex').slice(0,16),violations});
    }
  }
  return unsafe;
}

// Grandfather only the original statements in migrations that have already shipped.
export async function readLegacyMigrations() {
  return JSON.parse(await readFile(new URL('./migration-indexes-legacy.json',import.meta.url),'utf8'));
}

export async function unsafeMigrations(root = migrationsRoot) {
  const legacy = await readLegacyMigrations();
  return [...await checkMigrations(root)].filter(([file,{fingerprint}]) => legacy[file] !== fingerprint);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--legacy') {
    const legacy = Object.fromEntries([...await checkMigrations()].map(([file,{fingerprint}]) => [file,fingerprint]));
    console.log(JSON.stringify(legacy,null,2));
  } else {
    for (const [file,{violations}] of await unsafeMigrations()) {
      for (const {message} of violations) console.error(file+': '+message);
      process.exitCode = 1;
    }
  }
}
