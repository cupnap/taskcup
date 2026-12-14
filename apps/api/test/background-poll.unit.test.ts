import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {BackgroundPoll} from '../src/core/background-poll';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {promise, resolve, reject};
}

test('wakes during a tick coalesce and follow an empty read', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = deferred<'idle'>();
  let ticks = 0;
  const poll = new BackgroundPoll(async () => ++ticks === 1 ? first.promise : 'idle', {
    idle: {initialMs: 250, maxMs: 5000},
  });
  t.after(() => poll.stop());
  poll.start();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(ticks, 1);

  poll.wake();
  poll.wake();
  first.resolve('idle');
  await setImmediate();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(ticks, 2);
  t.mock.timers.tick(249);
  await setImmediate();
  assert.equal(ticks, 2);
});

test('wakes during an error and retry delay keep the failure backoff', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = deferred<never>();
  let ticks = 0;
  const poll = new BackgroundPoll(async () => ++ticks === 1 ? first.promise : 'idle', {
    idle: {initialMs: 250, maxMs: 5000},
    onError: () => 1000,
  });
  t.after(() => poll.stop());
  poll.start();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(ticks, 1);

  poll.wake();
  first.reject(Error('Dependency unavailable'));
  await setImmediate();
  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(ticks, 1);
  poll.wake();
  t.mock.timers.tick(499);
  await setImmediate();
  assert.equal(ticks, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(ticks, 2);
});

test('stop drains the active tick and cancels a queued wake', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = deferred<'idle'>();
  let ticks = 0;
  const poll = new BackgroundPoll(async () => { ticks++; return first.promise; });
  poll.start();
  t.mock.timers.tick(1);
  await setImmediate();

  poll.wake();
  let stopped = false;
  const stop = poll.stop().then(() => { stopped = true; });
  await setImmediate();
  const drainedEarly = stopped;
  first.resolve('idle');
  await stop;
  assert.equal(drainedEarly, false);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(ticks, 1);
});
