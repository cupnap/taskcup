import {compareMigrations} from '../apps/api/src/migration-order.cjs';
import {readFile, readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {hasWords, sqlName, sqlTokens, splitSql} from './migration-sql-tokens.mjs';

// An image of the previous release keeps running during a rolling upgrade and after a rollback, so a new
// migration only expands the released schema. Released tables and columns are removed in the next release.
const migrations = new URL('../apps/api/migrations/', import.meta.url);
const releasedList = new URL('./migration-released.txt', import.meta.url);
const keptByDrop = new Set(['constraint', 'default', 'not', 'expression', 'identity']);

function tableAt(tokens, start) {
  let index = start;
  if (hasWords(tokens,index,'if exists')) index += 2;
  if (hasWords(tokens,index,'only')) index++;
  return sqlName(tokens,index);
}

function columnAt(tokens, start) {
  let index = start;
  if (hasWords(tokens,index,'column')) index++;
  if (hasWords(tokens,index,'if exists') || hasWords(tokens,index,'if not exists'))
    index += hasWords(tokens,index,'if exists') ? 2 : 3;
  return sqlName(tokens,index)?.name;
}

// Master only reads this singleton. The replacement keeps both selected
// columns available without keeping a plaintext signing key in a table.
function keepsLegacyProofReader(file, statements, dropped) {
  if (file !== 'site-export/3655_site_export_seal_login_proof_key.sql' ||
      dropped.length !== 3 || !hasWords(dropped,2,'account_login_proof_key')) return false;
  return statements.slice(statements.indexOf(dropped)+1).some(statement =>
    hasWords(statement,0,'create view account_login_proof_key') &&
    statement.slice(3,9).map(token=>token.value).join(' ') === '( singleton , secret ) as');
}

function inspect(file, sql, schema, released, report) {
  const statements = splitSql(sqlTokens(sql),';');
  for (const statement of statements) {
    const line = statement[0].line;
    if (hasWords(statement,0,'create table') || hasWords(statement,0,'create unlogged table')) {
      const table = tableAt(statement,hasWords(statement,0,'create table') ? 2 : 3);
      const name = hasWords(statement,2,'if not exists') ? sqlName(statement,5)?.name : table?.name;
      if (!name) continue;
      if (released) schema.released.add(name);
      else schema.added.set(name,new Set(['*']));
      continue;
    }
    if (hasWords(statement,0,'drop table')) {
      if (keepsLegacyProofReader(file,statements,statement)) continue;
      for (const part of splitSql(statement.slice(2),',')) {
        const name = tableAt(part,0)?.name;
        if (!released && schema.released.has(name) && !schema.added.get(name)?.has('*'))
          report(line,`DROP TABLE ${name} removes a released table: keep it until the next release`);
      }
      continue;
    }
    if (!hasWords(statement,0,'alter table')) continue;
    const table = tableAt(statement,2);
    if (!table) continue;
    const added = schema.added.get(table.name) ?? new Set();
    schema.added.set(table.name,added);
    const contracted = !released && schema.released.has(table.name) && !added.has('*');
    for (const action of splitSql(statement.slice(table.end),',')) {
      if (hasWords(action,0,'add') && !hasWords(action,1,'constraint')) {
        const column = columnAt(action,1);
        if (column && !released) added.add(column);
      } else if (contracted && hasWords(action,0,'drop') && !keptByDrop.has(action[1]?.value)) {
        const column = columnAt(action,1);
        if (column && !added.has(column))
          report(line,`DROP COLUMN ${table.name}.${column} removes a released column: keep it until the next release`);
      } else if (contracted && hasWords(action,0,'rename') && !hasWords(action,1,'constraint')) {
        const column = hasWords(action,1,'to') ? undefined : columnAt(action,1);
        if (!column) report(line,`RENAME of released table ${table.name}: keep the name until the next release`);
        else if (!added.has(column))
          report(line,`RENAME of released column ${table.name}.${column}: keep the name until the next release`);
      }
    }
  }
}

export function migrationContractViolations(files) {
  const schema = {released: new Set(), added: new Map()};
  return files.flatMap(({file, sql, released}) => {
    const violations = [];
    inspect(file,sql,schema,released,(line,message) => violations.push({file,line,message}));
    return violations;
  });
}

export async function lintMigrationContracts() {
  const released = new Set((await readFile(releasedList,'utf8')).split('\n').filter(line => line && !line.startsWith('#')));
  const files = (await readdir(migrations,{recursive:true})).filter(file => file.endsWith('.sql'))
    .sort(compareMigrations);
  return migrationContractViolations(await Promise.all(files.map(async file =>
    ({file, sql: await readFile(new URL(file,migrations),'utf8'), released: released.has(file)}))));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = await lintMigrationContracts();
  for (const {file, line, message} of violations) console.error('apps/api/migrations/' + file + ':' + line + ' ' + message);
  if (violations.length) process.exitCode = 1;
}
