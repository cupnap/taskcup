import assert from 'node:assert/strict';
import test from 'node:test';
import {systemActorName} from '../src/core/request-locale';

test('the system actor uses the display language of issue activity and dashboard viewers', () => {
  assert.equal(systemActorName('ja'), 'システム');
  assert.equal(systemActorName('fa'), 'سامانه');
  assert.equal(systemActorName(undefined), 'System');
});
