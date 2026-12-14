import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

const eslint = new ESLint();
async function violations(file, code) {
  const [result] = await eslint.lintText(code, {filePath: 'apps/api/src/' + file});
  assert.equal(result.messages.some(message => message.fatal), false, JSON.stringify(result.messages));
  return result.messages.filter(message => message.ruleId === 'audit/audit-reads');
}

test('code outside the audit module cannot base decisions on audit journal rows', async () => {
  const reads = [
    "SELECT count(*) FROM audit_entries WHERE action='oauth.register'",
    'SELECT 1 FROM public."audit_entries" a WHERE a.actor_id=$1',
    'SELECT c.id FROM oauth_clients c JOIN audit_entries a ON a.object_id=c.id',
    'DELETE FROM sessions s USING audit_entries a WHERE a.actor_id=s.user_id',
    'SELECT * FROM /* journal */ audit_entries',
  ];
  for (const sql of reads) {
    assert.equal((await violations('modules/oauth/management-store.ts', 'db.query(' + JSON.stringify(sql) + ')')).length, 1, sql);
  }
  assert.equal((await violations('modules/security-detect/alerts.ts', 'db.query(`SELECT id FROM audit_entries WHERE at>${since}`)')).length, 1);
});

test('the audit module and maintenance writes stay allowed', async () => {
  const sql = JSON.stringify("SELECT id FROM audit_entries WHERE actor_id=$1");
  assert.equal((await violations('modules/audit/entries.ts', 'db.query(' + sql + ')')).length, 0);
  assert.equal((await violations('core/audit.ts', 'db.query(' + sql + ')')).length, 0);
  for (const write of [
    "INSERT INTO audit_entries(via,action) VALUES('system','directory-sync.manage')",
    "UPDATE audit_entries SET ip=NULL WHERE actor_id=$1",
    "DELETE FROM audit_entries WHERE at<$1",
  ]) assert.equal((await violations('modules/users/retention.ts', 'db.query(' + JSON.stringify(write) + ')')).length, 0, write);
});
