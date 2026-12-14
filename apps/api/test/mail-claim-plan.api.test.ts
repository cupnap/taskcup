import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mailDeliveryClaimSql} from '../src/modules/mail/delivery-claims';

test('every locking clause of the claim skips rows held by other transactions', () => {
  const clauses = [...mailDeliveryClaimSql.matchAll(/FOR UPDATE(?: OF [a-z_,]+)?( SKIP LOCKED)?/g)];
  assert.ok(clauses.length >= 4);
  for (const [clause, skip] of clauses) assert.ok(skip, clause + ' waits for the lock');
});
