import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

function statusUpdate(sourcePath: string, code: string) {
  const source = ts.createSourceFile(sourcePath, code, ts.ScriptTarget.Latest, true);
  const update = /\bupdate\s+(?:only\s+)?(?:(?:public|"public")\.)?"?issues"?\s+(?:(?:as\s+)?\w+\s+)?set\b([\s\S]*?)(?=\bwhere\b|\bfrom\b|\breturning\b|;|$)/gi;
  const statusAssignment = /\bstatus_id\b"?\s*=|\([^)]*\bstatus_id\b[^)]*\)\s*=/i;
  let updatesIssue = false;
  let updatesStatus = false;
  let mapsStatusColumn = false;

  function inspectSql(sql: string) {
    for (const [, assignments] of sql.matchAll(update)) {
      updatesIssue = true;
      if (statusAssignment.test(assignments!)) updatesStatus = true;
    }
  }

  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node)) inspectSql(node.text);
    if (ts.isPropertyAssignment(node)
      && ts.isStringLiteralLike(node.initializer)
      && node.initializer.text === 'status_id') mapsStatusColumn = true;
    if (ts.isTemplateExpression(node)) {
      inspectSql([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' '));
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return updatesStatus || (mapsStatusColumn && updatesIssue);
}

test('only IssueTransitions writes an existing issue status', () => {
  const root = join(__dirname, '../src');
  const writers = readdirSync(root, {recursive: true, encoding: 'utf8'})
    .filter((path) => path.endsWith('.ts') && statusUpdate(path, readFileSync(join(root, path), 'utf8')));
  assert.deepEqual(writers, ['modules/issues/transition.ts']);
});

test('status ownership rule catches SQL and dynamic field mappings', () => {
  assert.equal(statusUpdate('writer.ts', "db.query('UPDATE issues i SET status_id=$1 WHERE id=$2')"), true);
  assert.equal(statusUpdate('writer.ts', "db.query('UPDATE issues SET (title,status_id)=($1,$2)')"), true);
  assert.equal(statusUpdate('writer.ts', 'const fields = {statusId: "status_id"}; db.query(`UPDATE issues SET ${column}=$1`)'), true);
  assert.equal(statusUpdate('reader.ts', "const fields = {statusId: 'status_id'}; db.query('SELECT status_id FROM issues')"), false);
  assert.equal(statusUpdate('writer.ts', "db.query('UPDATE issues SET title=$1 WHERE status_id=$2')"), false);
});
