import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

const eslint = new ESLint();
async function violations(file, code) {
  const [result] = await eslint.lintText(code, {filePath: 'apps/api/src/modules/' + file});
  assert.equal(result.messages.some(message => message.fatal), false, JSON.stringify(result.messages));
  return result.messages.filter(message => message.ruleId === 'taskcup/issue-screen-writes');
}

test('new request handlers cannot mutate issue rows or screen-managed values directly', async () => {
  const writes = [
    'UPDATE issues SET title=$2 WHERE id=$1',
    'INSERT INTO /* issue creation */ public."issues"(title) VALUES($1)',
    'DELETE FROM issue_components WHERE issue_id=$1',
    'DELETE FROM issue_categories WHERE issue_id=$1',
    'MERGE INTO customfield_values USING new_values ON true WHEN MATCHED THEN DELETE',
    'COPY release_issue_versions(issue_id) FROM STDIN',
  ];
  for (const sql of writes) {
    const messages = await violations('automation/interpreter.ts', 'tx.client.query(' + JSON.stringify(sql) + ')');
    assert.deepEqual(messages.map(({messageId}) => messageId), ['sql'], sql);
  }
  const interpolated = 'tx.client.query(`UPDATE issues SET ${column}=$1 WHERE id=$2`)';
  assert.equal((await violations('mail/incoming/messages.ts', interpolated)).length, 1);
});

test('protected writers cannot be called by a new entry point', async () => {
  const calls = [
    "import { mutateBoardVersionMembers as bypass } from '../releases'; bypass(tx);",
    "hierarchy['setSecurityLevel'](tx, actor, issue, levelId);",
    "const { setSecurityLevel: assign } = hierarchy; assign(tx, actor, issue, levelId);",
    "import { moveKanbanVersionBatch } from '../releases/board-assignments'; moveKanbanVersionBatch(tx);",
  ];
  for (const code of calls) {
    const messages = await violations('boards/move.ts', code);
    assert.deepEqual(messages.map(({messageId}) => messageId), ['writer'], code);
  }
});

test('demo bootstrap may insert fixture issues and components while runtime updates stay guarded', async () => {
  for (const [file, table] of [['demo/seed-work.ts', 'issues'], ['demo/seed.ts', 'issue_components']]) {
    const insert = `tx.client.query('INSERT INTO public."${table}" SELECT * FROM new_rows')`;
    assert.deepEqual(await violations(file, insert), []);
    assert.equal((await violations('demo/index.ts', insert)).length, 1);
    for (const write of ['UPDATE ' + table + ' SET id=$1', 'DELETE FROM ' + table, 'COPY ' + table + ' FROM STDIN']) {
      assert.equal((await violations(file, 'tx.client.query(' + JSON.stringify(write) + ')')).length, 1);
    }
  }
});

test('issue services, catalogue maintenance and reads retain their existing paths', async () => {
  const read = "tx.client.query('SELECT title FROM issues WHERE id=$1 FOR UPDATE OF issues')";
  assert.deepEqual(await violations('automation/interpreter.ts', read), []);
  const update = "tx.client.query('UPDATE issues SET title=$2 WHERE id=$1')";
  assert.deepEqual(await violations('issues/service.ts', update), []);
  const migration = "tx.client.query('UPDATE customfield_values SET value=$1')";
  assert.deepEqual(await violations('customfields/transfer.ts', migration), []);
  const categoryTransfer = "tx.client.query('DELETE FROM issue_categories WHERE category_id=$1')";
  assert.deepEqual(await violations('categories/transfer.ts', categoryTransfer), []);
  const release = "tx.client.query('DELETE FROM release_issue_versions WHERE issue_id=$1')";
  assert.deepEqual(await violations('releases/board-assignments.ts', release), []);
  const references = "import { mutateBoardVersionMembers } from '../releases'; mutateBoardVersionMembers(tx);";
  assert.deepEqual(await violations('boards/versions.ts', references), []);
});
