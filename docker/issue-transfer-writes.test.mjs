import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {ESLint, Linter} from 'eslint';
import {issueTransferWrites} from './issue-transfer-writes.mjs';

const config = [{
  plugins:{taskcup:{rules:{'issue-transfer-writes':issueTransferWrites}}},
  rules:{'taskcup/issue-transfer-writes':'error'},
}];

function verify(code,name = 'bulk/jobs') {
  return new Linter().verify(code,config,{filename:'apps/api/src/modules/'+name+'.js'});
}

test('bulk modules reuse core issue transfer savepoints, lock timeouts and backoff', () => {
  for (const sql of ["SAVEPOINT another_queue", "SET LOCAL lock_timeout='500ms'",
    "SELECT set_config('lock_timeout','500',true)", 'UPDATE moved SET ready_at=now()+power(2,attempts)']) {
    assert.equal(verify('tx.client.query('+JSON.stringify(sql)+')')[0]?.ruleId,'taskcup/issue-transfer-writes');
  }
  assert.equal(verify('tx.client.query(`ROLLBACK TO SAVEPOINT ${name}`)').length,1);
  assert.deepEqual(verify("tx.client.query('UPDATE bulk_tasks SET processed=processed+1')"),[]);
});

test('core keeps one transfer retry helper: other core files cannot add their own savepoint, lock timeout or backoff', async () => {
  const eslint = new ESLint({cwd:fileURLToPath(new URL('..',import.meta.url))});
  for (const file of ['apps/api/src/core/transfer-attempt.ts','apps/api/src/core/issue-transfer.ts','apps/api/src/modules/issue-ops/management-migration.ts'])
    assert.ok([2,'error'].includes([(await eslint.calculateConfigForFile(file)).rules?.['taskcup/issue-transfer-writes']].flat()[0]),file);
  const typed = [{...config[0],files:['**/*.ts']}];
  const core = (code,name) => new Linter().verify(code,typed,{filename:'apps/api/src/core/'+name+'.ts'});
  for (const sql of ["SAVEPOINT transfer_batch", "SET LOCAL lock_timeout='300ms'",
    "UPDATE jobs SET ready_at=clock_timestamp()+least(30,power(2,attempts))*interval '1 second'"])
    assert.equal(core('client.query('+JSON.stringify(sql)+')','transfer-attempt')[0]?.ruleId,'taskcup/issue-transfer-writes');
  assert.deepEqual(core("client.query('SAVEPOINT issue_transfer_attempt')",'issue-transfer'),[]);
  assert.deepEqual(core('client.query(`SAVEPOINT workflow_regex; ${deadline}`)','safe-regex'),[]);
});
