import {compareMigrations} from '../apps/api/src/migration-order.cjs';
import {createHash} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {concurrentIndexSteps} from '../apps/api/src/concurrent-migration.cjs';
import {dynamicName, dynamicSql, rawDynamic} from './migration-sql-dynamic.mjs';
import {closingDelimiter, hasWords, isIdentifier, splitSql, sqlName, sqlTokens, symbol} from './migration-sql-tokens.mjs';

// Rewriting rows of a table that grows with the issues inside a migration holds its locks for as long as
// the copy takes on a production database. New migrations change the schema; a background worker fills
// existing rows in portions. Only migrations that already ran in production (master) are exempt.
const migrations = new URL('../apps/api/migrations/', import.meta.url);
const released = new URL('./migration-backfill-released.txt', import.meta.url);
export const hotTables = new Set([
  'issues', 'query_document_issue_rows', 'query_documents', 'query_issue_substrings', 'issue_history',
  'issue_comments', 'issue_links', 'issue_components', 'issue_attachments', 'issue_watchers', 'issue_votes',
  'issue_properties', 'issue_checklist_items', 'customfield_values', 'release_issue_versions',
  'board_sprint_history', 'worklog_entries', 'worklog_estimates', 'worklog_subtask_totals', 'vcs_issue_links',
  'outbox_events', 'notifications', 'audit_entries', 'webhook_deliveries', 'mail_delivery',
  'issue_flag_comments', 'sessions', 'policy_guests', 'query_comment_activity',
  'vcs_deliveries', 'plugin_operations', 'mail_inbox_logs', 'query_issue_views', 'webhook_attempts',
  'webhook_stream_entries', 'notification_events', 'security_detect_attachment_scans',
]);
const singleKeys = new Map([
  ...['issues','query_document_issue_rows','issue_history','issue_comments','issue_links','issue_attachments',
    'board_sprint_history','worklog_entries','outbox_events','notifications','audit_entries','webhook_deliveries',
    'mail_delivery','sessions'].map(name => [name, 'id']),
  ...['query_issue_substrings','worklog_estimates','worklog_subtask_totals'].map(name => [name, 'issue_id']),
  ['policy_guests','user_id'],
]);

// Both STABLE and IMMUTABLE expressions use PostgreSQL's fast ADD COLUMN path.
const fastDefaultCalls = new Set([
  'abs','btrim','cast','coalesce','concat','current_date','current_time','current_timestamp',
  'date_trunc','extract','greatest','jsonb_build_array','jsonb_build_object','least','left','length',
  'localtime','localtimestamp','lower','make_date','now','nullif','replace','round','statement_timestamp',
  'substring','to_char','to_jsonb','transaction_timestamp','trim','upper',
]);
const writes = new Map([['update','UPDATE'], ['delete from','DELETE'], ['insert into','INSERT from a query'], ['merge into','MERGE']]);
const inactiveDeclarations = [
  'create trigger','create or replace trigger','create constraint trigger',
  'create rule','create or replace rule','create view','create or replace view','create policy',
  'alter function','alter procedure','comment on function','comment on procedure','grant','revoke',
];

function topLevel(tokens) {
  const result = [];
  for (let index = 0; index < tokens.length; index++) {
    result.push(index);
    if (symbol(tokens,index,'(') || symbol(tokens,index,'[')) index = closingDelimiter(tokens,index);
  }
  return result;
}

function wordIndex(tokens, words, start = 0) {
  return topLevel(tokens).find(index => index >= start && hasWords(tokens,index,words)) ?? -1;
}

function relationAt(tokens, index) {
  if (!hasWords(tokens,index,'only')) return sqlName(tokens,index);
  if (!symbol(tokens,index + 1,'(')) return sqlName(tokens,index + 1);
  const name = sqlName(tokens,index + 2);
  return name && symbol(tokens,name.end,')') ? {...name,end:name.end + 1} : undefined;
}

function reportsAgainst(relation) {
  if (relation?.parts.some(part => part.includes(dynamicName))) return '<dynamic relation>';
  return hotTables.has(relation?.name) ? relation.name : undefined;
}

function reportsAgainstIndex(tokens, start, indexes) {
  const name = sqlName(tokens,start);
  if (!name) return undefined;
  if (indexes.has(name.key)) return reportsAgainst(indexes.get(name.key));
  // An isolated migration may refer to a constraint's implicit index.
  return [...hotTables].filter(table => name.name.startsWith(table + '_'))
    .sort((a,b) => b.length - a.length)[0];
}

function inspectMaintenance(tokens, index, state, report) {
  const matches = words => hasWords(tokens,index,words);
  if (matches('alter index')) {
    const start = index + (hasWords(tokens,index + 2,'if exists') ? 4 : 2);
    const name = sqlName(tokens,start);
    const hot = reportsAgainstIndex(tokens,start,state.indexes);
    if (hot && name && hasWords(tokens,name.end,'set tablespace'))
      report(hot,'ALTER INDEX SET TABLESPACE copies an existing large index');
    return;
  }
  const operation = tokens[index].value;
  if (!['reindex','lock','cluster','vacuum','copy'].includes(operation)) return;
  const options = symbol(tokens,index + 1,'(') ? closingDelimiter(tokens,index + 1) : index;
  let start = options === index ? index + 1 + Number(matches('lock table')) : options + 1;
  if (operation === 'reindex') {
    const concurrent = hasWords(tokens,start + 1,'concurrently');
    const hot = hasWords(tokens,start,'index') ? reportsAgainstIndex(tokens,start + 1,state.indexes) :
      hasWords(tokens,start,'table') ? reportsAgainst(relationAt(tokens,start + 1)) :
        ['schema','database','system'].some(word => hasWords(tokens,start,word)) ? '<database>' : undefined;
    if (concurrent) report('<concurrent migration>','REINDEX CONCURRENTLY cannot run in a migration transaction');
    else if (hot) report(hot,'REINDEX without CONCURRENTLY blocks writes');
    return;
  }
  if (operation === 'vacuum') {
    const full = hasWords(tokens,start,'full') ||
      tokens.slice(index + 2,options).some((_,at,params) => hasWords(params,at,'full') &&
        !['false','off'].some(value => hasWords(params,at + 1,value)));
    if (!full) return;
    start += Number(hasWords(tokens,start,'full'));
  }
  start += Number(hasWords(tokens,start,'verbose'));
  const message = operation.toUpperCase() + ' may rewrite or lock an existing large table';
  if (start >= tokens.length && ['cluster','vacuum'].includes(operation)) report('<database>',message);
  for (const part of splitSql(tokens.slice(start),',')) {
    const target = relationAt(part,0);
    const hot = reportsAgainst(target);
    if (!hot) continue;
    const direction = symbol(part,target.end,'(') ? closingDelimiter(part,target.end) + 1 : target.end;
    if (operation !== 'copy' || hasWords(part,direction,'from')) report(hot,message);
  }
}

function stripParens(tokens) {
  while (symbol(tokens,0,'(') && closingDelimiter(tokens,0) === tokens.length - 1) tokens = tokens.slice(1,-1);
  return tokens;
}

function literal(tokens) {
  const value = stripParens(tokens);
  if (!['string','number'].includes(value[0]?.kind)) return false;
  if (value.length === 1) return true;
  const type = sqlName(value,2);
  return symbol(value,1,'::') && type?.end === value.length && ['uuid','text','integer','int','bigint'].includes(type.name);
}

function boundedWrite(tokens, relation) {
  const key = singleKeys.get(relation.name);
  if (!key) return false;
  const end = topLevel(tokens.slice(relation.end)).find(index => symbol(tokens,relation.end + index,')'));
  const local = end === undefined ? tokens : tokens.slice(0,relation.end + end);
  // The target may be in a data-changing CTE. WHERE must belong to this
  // write, and a point predicate in the outer statement does not bound it.
  const where = wordIndex(local.slice(relation.end),'where') + relation.end;
  if (where < relation.end) return false;
  const returning = wordIndex(local.slice(where + 1),'returning') + where + 1;
  const predicate = stripParens(local.slice(where + 1, returning > where ? returning : undefined));
  if (wordIndex(predicate,'or') >= 0) return false;
  const alias = sqlName(tokens, relation.end + Number(hasWords(tokens,relation.end,'as')))?.name;
  let start = 0;
  const conjuncts = [...topLevel(predicate).filter(index => hasWords(predicate,index,'and')), predicate.length];
  return conjuncts.some(end => {
    const term = stripParens(predicate.slice(start,end));
    start = end + 1;
    const column = sqlName(term,0);
    return column?.name === key && (column.parts.length === 1 || [alias,relation.name].includes(column.parts.at(-2)))
      && symbol(term,column.end,'=') && literal(term.slice(column.end + 1));
  });
}

function insertFromQuery(tokens, relation) {
  let start = relation.end;
  if (hasWords(tokens,start,'as')) start += 2;
  // Skip the target column list. INSERT ... VALUES(...) has a fixed number
  // of rows even when its scalar values contain subqueries.
  if (symbol(tokens,start,'(') && !['select','table','with'].some(word => hasWords(tokens,start + 1,word)))
    start = closingDelimiter(tokens,start) + 1;
  if (hasWords(tokens,start,'overriding')) start += 3;
  return !hasWords(tokens,start,'values') && !hasWords(tokens,start,'default values');
}

function routineDeclaration(tokens, index) {
  if (!hasWords(tokens,index,'create')) return;
  const start = index + (hasWords(tokens,index + 1,'or replace') ? 3 : 1);
  if (!hasWords(tokens,start,'function') && !hasWords(tokens,start,'procedure')) return;
  const routine = sqlName(tokens,start + 1);
  if (!routine || !symbol(tokens,routine.end,'(')) return;
  const rest = tokens.slice(closingDelimiter(tokens,routine.end) + 1);
  const as = wordIndex(rest,'as');
  const body = rest[as + 1];
  if (as >= 0 && ['body','string'].includes(body?.kind)) return {routine, body: sqlTokens(body.value,body.line), stable: isStable(rest)};
  const atomic = wordIndex(rest,'begin atomic');
  const returns = wordIndex(rest,'return');
  return {routine, stable: isStable(rest), body: atomic >= 0 ? rest.slice(atomic + 2,-1) : returns >= 0 ? rest.slice(returns + 1) : []};
}

function isStable(tokens) {
  return wordIndex(tokens,'stable') >= 0 || wordIndex(tokens,'immutable') >= 0;
}

function volatileDefault(tokens, routines) {
  const start = wordIndex(tokens,'default');
  if (start < 0) return false;
  const end = topLevel(tokens).find(index => index > start &&
    ['constraint','not null','check','unique','primary key','references','generated','collate']
      .some(words => hasWords(tokens,index,words)));
  const expression = tokens.slice(start + 1,end);
  return expression.some((_,index) => {
    const call = sqlName(expression,index);
    if (!call || !symbol(expression,call.end,'(') || symbol(expression,index - 1,'.') || symbol(expression,index - 1,'::'))
      return false;
    if (['check','varchar','numeric','timestamp','time','varying','in'].includes(call.name)) return false;
    const routine = routines.get(call.key);
    return routine ? !routine.stable : !fastDefaultCalls.has(call.name) || (call.parts.length > 1 && call.parts.at(-2) !== 'pg_catalog');
  });
}

function nonNullColumn(tokens, start) {
  if (!hasWords(tokens,start,'check') || !symbol(tokens,start + 1,'(')) return;
  const condition = stripParens(tokens.slice(start + 2,closingDelimiter(tokens,start + 1)));
  if (isIdentifier(condition[0]) && condition.length === 4 && hasWords(condition,1,'is not null')) return condition[0].value;
}

function declaredType(tokens, start) {
  const type = sqlName(tokens,start);
  if (!type) return;
  const varying = type.name === 'character' && hasWords(tokens,type.end,'varying');
  let end = type.end + Number(varying);
  let name = varying ? 'varchar' : ({int:'integer',int4:'integer',int8:'bigint',int2:'smallint',bool:'boolean'})[type.name] ?? type.name;
  const parameterized = symbol(tokens,end,'(');
  const closing = parameterized ? closingDelimiter(tokens,end) : end - 1;
  const modifier = parameterized ? tokens.slice(end + 1,closing).map(token => token.value).join('') : '';
  end = closing + 1;
  if (hasWords(tokens,end,'with time zone')) {
    name = ({time:'timetz',timestamp:'timestamptz'})[name] ?? name;
    end += 3;
  } else if (hasWords(tokens,end,'without time zone')) end += 3;
  if (name === 'double' && hasWords(tokens,end,'precision')) {
    name = 'float8';
    end++;
  }
  if (hasWords(tokens,end,'array') || symbol(tokens,end,'[')) name += '[]';
  return {name:type.parts.length > 1 && type.parts.at(-2) !== 'pg_catalog' ? type.key : name, modifier};
}

function sameStorage(previous, next) {
  if (!previous || !next) return false;
  if (previous.name === next.name && previous.modifier === next.modifier) return true;
  if (!['text','varchar'].includes(previous.name) || !['text','varchar'].includes(next.name)) return false;
  return !next.modifier || (previous.modifier && Number(next.modifier) >= Number(previous.modifier));
}

function inspectAlter(tokens, relation, report, state) {
  const existing = state.newTables.has(relation.key) ? undefined : reportsAgainst(relation);
  const commands = splitSql(tokens.slice(relation.end + Number(symbol(tokens,relation.end,'*'))),',');
  const checks = state.checks.get(relation.key) ?? new Map();
  const columns = state.columns.get(relation.key) ?? new Map();
  state.checks.set(relation.key,checks);
  state.columns.set(relation.key,columns);
  // PostgreSQL may reorder subcommands. A CHECK dropped by the same ALTER
  // cannot prove NOT NULL, even when its DROP appears after SET NOT NULL.
  const drops = commands.filter(command => hasWords(command,0,'drop constraint'))
    .map(command => command[hasWords(command,2,'if exists') ? 4 : 2]?.value);
  for (const [name] of checks) if (drops.includes(name)) checks.delete(name);
  for (const command of commands) {
    const line = command[0].line;
    const flag = message => { if (existing) report(line,existing,message); };
    if (hasWords(command,0,'add')) {
      const start = 1 + Number(hasWords(command,1,'column'));
      const named = hasWords(command,start,'constraint');
      const definition = named ? start + 2 : hasWords(command,start,'if not exists') ? start + 3 : start;
      const check = wordIndex(command,'check',definition);
      const reference = wordIndex(command,'references',definition);
      const deferred = wordIndex(command,'not valid',definition) >= 0;
      if ((check >= 0 || reference >= 0) && !deferred) flag('CHECK or foreign key without NOT VALID');
      if (wordIndex(command,'generated',definition) >= 0 && wordIndex(command,'stored',definition) >= 0)
        flag('adding a stored generated column');
      if (wordIndex(command,'generated',definition) >= 0 && wordIndex(command,'identity',definition) >= 0)
        flag('adding an identity column');
      if (volatileDefault(command,state.routines)) flag('adding a column with a potentially volatile DEFAULT');
      if (['unique','primary key','exclude'].some(words => wordIndex(command,words,definition) >= 0) &&
          wordIndex(command,'using index',definition) < 0) flag('adding an index-backed constraint without USING INDEX');
      if (named && check >= 0) {
        const column = nonNullColumn(command,check);
        if (column) checks.set(command[start + 1].value,{column, validated: !deferred});
      }
      if (isIdentifier(command[definition]) && !named && !['foreign','check','unique','primary','exclude'].includes(command[definition].value)) {
        const type = sqlName(command,definition + 1);
        if (['serial','serial2','serial4','serial8','smallserial','bigserial'].includes(type?.name))
          flag('adding a serial column rewrites existing rows');
        if (state.checkedDomains.has(type?.key)) flag('adding a column with a constrained domain rewrites existing rows');
        const notNull = wordIndex(command,'not null',definition);
        const defaultAt = wordIndex(command,'default',definition);
        if (notNull >= 0 && (defaultAt < 0 || hasWords(command,defaultAt + 1,'null')))
          flag('adding a NOT NULL column without a value for existing rows');
        columns.set(command[definition].value,declaredType(command,definition + 1));
      }
    } else if (['set logged','set unlogged','set tablespace','set access method']
        .some(words => hasWords(command,0,words))) {
      flag('ALTER TABLE requests a table rewrite');
    } else if (hasWords(command,0,'rename constraint') && hasWords(command,3,'to')) {
      const previous = command[2]?.value;
      const next = command[4]?.value;
      if (checks.has(previous) && next) checks.set(next,checks.get(previous));
      checks.delete(previous);
    } else if (hasWords(command,0,'validate constraint')) {
      flag('VALIDATE CONSTRAINT belongs in a background job');
      const check = checks.get(command[2]?.value);
      if (check) check.validated = true;
    } else if (hasWords(command,0,'alter')) {
      const at = 1 + Number(hasWords(command,1,'column'));
      const column = command[at]?.value;
      if (hasWords(command,at + 1,'set not null') &&
          ![...checks.values()].some(check => check.column === column && check.validated))
        flag('SET NOT NULL without a validated CHECK for this column');
      if (hasWords(command,at + 1,'set expression as')) flag('rewriting a generated column expression');
      const type = hasWords(command,at + 1,'type') ? at + 2 : hasWords(command,at + 1,'set data type') ? at + 4 : 0;
      if (type) {
        const next = declaredType(command,type);
        const using = wordIndex(command,'using',type);
        const value = using < 0 ? [] : stripParens(command.slice(using + 1));
        if (!sameStorage(columns.get(column),next) || wordIndex(command,'collate',type) >= 0 ||
            (using >= 0 && (value.length !== 1 || value[0].value !== column || !isIdentifier(value[0]))))
          flag('ALTER COLUMN TYPE may rewrite existing rows or rebuild indexes');
        columns.set(column,next);
      }
    }
  }
}

function scanStatements(tokens, state, report, options = {}) {
  const constants = new Map();
  for (const statement of splitSql(tokens,';')) {
    for (let index = 0; index < statement.length; index++) {
      const t = statement[index];
      if (!isIdentifier(t)) continue;
      const line = options.line ?? t.line;
      const matches = words => hasWords(statement,index,words);
      const emit = (table,message) => report(line,table,message);
      const routine = routineDeclaration(statement,index);
      if (routine) {
        state.routines.set(routine.routine.key,routine);
        break;
      }
      const atStatementStart = index === 0;
      if (atStatementStart && inactiveDeclarations.some(matches)) break;
      if (matches('drop function') || matches('drop procedure')) {
        const name = sqlName(statement,index + (hasWords(statement,index + 2,'if exists') ? 4 : 2));
        if (name) state.routines.delete(name.key);
        break;
      }
      if (atStatementStart && matches('do')) {
        const body = statement.slice(index + 1).find(token => ['body','string'].includes(token.kind));
        if (body) scanStatements(sqlTokens(body.value,body.line),state,report,{...options,embedded:true});
        break;
      }
      if (matches('create domain')) {
        const domain = sqlName(statement,index + 2);
        if (domain && ['check','not null'].some(words => wordIndex(statement,words,domain.end) >= 0))
          state.checkedDomains.add(domain.key);
        break;
      }
      if (matches('create table')) {
        const name = sqlName(statement,index + (hasWords(statement,index + 2,'if not exists') ? 5 : 2));
        if (!name) break;
        if (!hasWords(statement,index + 2,'if not exists')) state.newTables.add(name.key);
        if (symbol(statement,name.end,'(')) {
          const columns = new Map();
          for (const definition of splitSql(statement.slice(name.end + 1,closingDelimiter(statement,name.end)),','))
            if (isIdentifier(definition[0])) columns.set(definition[0].value,declaredType(definition,1));
          state.columns.set(name.key,columns);
        }
        const hot = reportsAgainst(name);
        if (hot && wordIndex(statement,'as',name.end) >= 0 && wordIndex(statement,'with no data',name.end) < 0)
          emit(hot,'CREATE TABLE AS copies existing rows inside a migration');
        break;
      }
      if (atStatementStart || options.embedded && t.kind === 'word') inspectMaintenance(statement,index,state,emit);
      if (matches('create index') || matches('create unique index')) {
        const start = index + (matches('create index') ? 2 : 3);
        const on = wordIndex(statement,'on',start);
        const name = on < 0 ? undefined : relationAt(statement,on + 1);
        const indexAt = start + Number(hasWords(statement,start,'concurrently'));
        const indexName = sqlName(statement,indexAt + (hasWords(statement,indexAt,'if not exists') ? 3 : 0));
        if (name && indexName && indexName.end <= on) state.indexes.set(indexName.key,name);
        const hot = reportsAgainst(name);
        if (hot && !state.newTables.has(name.key) && (!hasWords(statement,start,'concurrently') ||
            options.embedded || !state.file.endsWith('_concurrent.sql')))
          emit(hot,'CREATE INDEX on an existing large table requires CONCURRENTLY in a _concurrent.sql migration');
        break;
      }
      if (matches('alter table')) {
        const start = index + (hasWords(statement,index + 2,'if exists') ? 4 : 2);
        const target = relationAt(statement,start);
        if (target) inspectAlter(statement,target,(origin,...args) => report(options.line ?? origin,...args),state);
        break;
      }
      if (matches('truncate') && !hasWords(statement,index - 1,'after')) {
        const start = index + (matches('truncate table') ? 2 : 1);
        for (const part of splitSql(statement.slice(start),',')) {
          const target = relationAt(part,0);
          const hot = reportsAgainst(target);
          if (hot) emit(hot,'TRUNCATE removes rows of a large table inside a migration');
        }
      }
      for (const [phrase, label] of writes) {
        if (!matches(phrase)) continue;
        const target = relationAt(statement,index + phrase.split(' ').length);
        const hot = reportsAgainst(target);
        if (!hot) continue;
        if (phrase === 'insert into' && !insertFromQuery(statement,target)) continue;
        if (['update','delete from'].includes(phrase) && boundedWrite(statement,target)) continue;
        emit(hot,label + ' may change existing rows inside a migration. Fill them with a background worker in portions');
      }
      if (options.embedded && matches('execute')) {
        const end = topLevel(statement).find(at => at > index && ['into','using'].some(word => hasWords(statement,at,word)));
        const sql = dynamicSql(statement.slice(index + 1,end),constants);
        if (sql.includes(rawDynamic))
          emit('<dynamic SQL>','EXECUTE requires a statically identifiable command in a migration');
        else scanStatements(sqlTokens(sql,line),state,report,{...options,line,embedded:true});
        // The text expression and arguments will be examined as SQL above.
        index = (end ?? statement.length) - 1;
        continue;
      }
      if (options.embedded && matches('constant') && isIdentifier(statement[index - 1])) {
        const assignment = statement.findIndex((_,at) => at > index && symbol(statement,at,':='));
        if (assignment >= 0) constants.set(statement[index - 1].value,dynamicSql(statement.slice(assignment + 1),constants));
      }
      const name = sqlName(statement,index);
      if (!name || symbol(statement,index - 1,'.') || hasWords(statement,index - 1,'into') ||
          !symbol(statement,name.end,'(')) continue;
      if (options.embedded && name.parts.some(part => part.includes(dynamicName)))
        emit('<dynamic SQL>','EXECUTE of a dynamic routine may change existing rows inside a migration');
      const called = state.routines.get(name.key);
      if (called && !options.callers?.has(name.key)) {
        const callers = new Set(options.callers).add(name.key);
        scanStatements(called.body,state,report,{line,embedded:true,callers});
      }
    }
  }
}

// Hot tables the current release creates: still empty when the later migrations of that release run, which
// may validate or index them in place. A table counts only while its creator has not run in production, and
// only up to the last number of the release: the list of released migrations can lag behind master, so every
// other hot table is taken to hold rows.
const releaseTables = new Map([
  ['public.security_detect_attachment_scans', {creator:'security-detect/3517_security_detect_scan_queue.sql', last:3549}],
]);

const migrationState = () => ({routines:new Map(), columns:new Map(), checks:new Map(), indexes:new Map(), checkedDomains:new Set(),
  emptyTables:new Map()});

function inspectMigration(file,sql,previous = migrationState(),exempt = false) {
  const number = Number(file.split('/').at(-1).slice(0,4));
  const empty = [...previous.emptyTables].filter(([,last]) => number <= last).map(([table]) => table);
  const state = {...previous,file,newTables:new Set(exempt ? [] : empty)};
  const violations = new Map();
  const report = (line,table,message) => {
    if (!exempt) violations.set(JSON.stringify([line,table,message]),{line,table,message});
  };
  if (file.endsWith('_concurrent.sql')) {
    try { concurrentIndexSteps(sql,file); }
    catch (error) { report(1,'<concurrent migration>',error.message); }
  }
  scanStatements(sqlTokens(sql),state,report);
  if (!exempt) for (const table of state.newTables) {
    const release = releaseTables.get(JSON.parse(table).join('.'));
    if (release?.creator === file) previous.emptyTables.set(table,release.last);
  }
  return [...violations.values()];
}

export function migrationBackfillViolations(file, sql) {
  return inspectMigration(file,sql);
}

export const fingerprint = (file, sql) => file + ' ' + createHash('sha256').update(sql).digest('hex');

export async function readReleased() {
  return new Set((await readFile(released, 'utf8')).split('\n').filter(line => line && !line.startsWith('#')));
}

// Migrations in the order migrate runs them: [file, sql, released][].
export function migrationSeriesViolations(series) {
  const previous = migrationState();
  return series.flatMap(([file,sql,released]) => inspectMigration(file,sql,previous,released).map(violation => ({file,...violation})));
}

// [file, sql] of every migration, in the order migrate runs them.
export async function readMigrations() {
  const files = (await readdir(migrations,{recursive:true})).filter(file => file.endsWith('.sql'))
    .sort(compareMigrations);
  return Promise.all(files.map(async file => [file,await readFile(new URL(file,migrations),'utf8')]));
}

export async function lintMigrationBackfills(exempt = new Set()) {
  return migrationSeriesViolations((await readMigrations()).map(([file,sql]) => [file,sql,exempt.has(fingerprint(file,sql))]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = await lintMigrationBackfills(await readReleased());
  for (const {file, line, message} of violations) console.error('apps/api/migrations/' + file + ':' + line + ' ' + message);
  if (violations.length) process.exitCode = 1;
}
