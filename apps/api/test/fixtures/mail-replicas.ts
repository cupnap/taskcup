import assert from 'node:assert/strict';
import {fork, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import type {TestContext} from 'node:test';
import {createApp} from '../../src/bootstrap';
import {MailWorker} from '../../src/modules/mail/worker';
import {mailFixture} from './mail-test';

// The test process serves the API without a mail worker; forked replicas deliver the mail.
export async function mailReplicaFixture(t: TestContext) {
  const replicas = new Map<ChildProcess, Promise<unknown>>();
  t.after(async () => {
    for (const child of replicas.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(replicas.values());
  });
  const f = await mailFixture(t, async () => {
    const app = await createApp();
    app.get(MailWorker).onApplicationBootstrap = () => undefined;
    return app;
  });
  async function start() {
    const child = fork('test/fixtures/mail-replica.ts', {execArgv: ['--import', 'tsx']});
    replicas.set(child, once(child, 'exit'));
    const [ready] = await once(child, 'message', {signal: AbortSignal.timeout(15_000)});
    assert.equal(ready, 'ready');
    return child;
  }
  return {f, start, exited: (child: ChildProcess) => replicas.get(child)};
}
