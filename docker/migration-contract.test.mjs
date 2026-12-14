import assert from 'node:assert/strict';
import test from 'node:test';
import {lintMigrationContracts, migrationContractViolations} from './migration-contract.mjs';

const released = {file: 'automation/2600_automation_rules.sql', released: true, sql: `
  CREATE TABLE automation_limits (singleton boolean PRIMARY KEY, plan text NOT NULL DEFAULT 'dc');
  CREATE TABLE IF NOT EXISTS automation_usage (month date PRIMARY KEY, overage_steps bigint NOT NULL DEFAULT 0);
  ALTER TABLE automation_limits ADD COLUMN allow_overage boolean NOT NULL DEFAULT false;`};
const messages = sql => migrationContractViolations([released, {file: 'automation/2814_automation_new.sql', released: false, sql}])
  .map(({line, message}) => line + ' ' + message);

test('a new migration keeps the released tables and columns the previous image reads', () => {
  assert.deepEqual(messages(`ALTER TABLE automation_limits
    DROP COLUMN plan,
    DROP allow_overage,
    ADD COLUMN version integer NOT NULL DEFAULT 0;
  ALTER TABLE ONLY public.automation_usage DROP COLUMN IF EXISTS overage_steps;`), [
    '1 DROP COLUMN automation_limits.plan removes a released column: keep it until the next release',
    '1 DROP COLUMN automation_limits.allow_overage removes a released column: keep it until the next release',
    '5 DROP COLUMN automation_usage.overage_steps removes a released column: keep it until the next release',
  ]);
  assert.deepEqual(messages('DROP TABLE IF EXISTS automation_usage, staging;'), [
    '1 DROP TABLE automation_usage removes a released table: keep it until the next release',
  ]);
  assert.deepEqual(messages('ALTER TABLE automation_limits RENAME COLUMN plan TO edition;\nALTER TABLE automation_usage RENAME TO usage;'), [
    '1 RENAME of released column automation_limits.plan: keep the name until the next release',
    '2 RENAME of released table automation_usage: keep the name until the next release',
  ]);
});

test('a new migration may change what it added and constraints of released tables', () => {
  assert.deepEqual(messages(`ALTER TABLE automation_limits ADD COLUMN version integer NOT NULL DEFAULT 0;
    ALTER TABLE automation_limits DROP COLUMN version, DROP CONSTRAINT automation_limits_plan_check,
      ALTER COLUMN plan DROP DEFAULT, ALTER COLUMN plan DROP NOT NULL;
    ALTER TABLE automation_limits RENAME CONSTRAINT a TO b;
    CREATE TABLE automation_staging (id uuid);
    ALTER TABLE automation_staging DROP COLUMN id;
    DROP TABLE automation_staging;
    COMMENT ON COLUMN automation_limits.plan IS 'drop in the next release';`), []);
});

test('only the login proof migration may replace its legacy read-only table with the compatible view', () => {
  const proof = {file:'mfa/1640_mfa_login_proof_of_work.sql',released:true,
    sql:'CREATE TABLE account_login_proof_key(singleton boolean,secret text);'};
  const file = 'site-export/3655_site_export_seal_login_proof_key.sql';
  const sql = "DROP TABLE account_login_proof_key; CREATE VIEW account_login_proof_key (singleton, secret) AS SELECT true, 'fallback';";
  const violations = (name, migration) => migrationContractViolations([proof,{file:name,released:false,sql:migration}]);
  assert.deepEqual(violations(file,sql), []);
  assert.equal(violations(file,sql.replace('singleton, secret','singleton, key')).length, 1);
  assert.equal(violations(file,sql.replace('key;','key CASCADE;')).length, 1);
  assert.equal(violations('mfa/1641_mfa_other.sql',sql).length, 1);
});

test('new migrations keep every column of the released image', async () => {
  assert.deepEqual((await lintMigrationContracts()).map(({file, line, message}) => file + ':' + line + ' ' + message), []);
});
