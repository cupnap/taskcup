import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {ComponentTransfer} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from '../issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

export async function waitForComponentTransfer(f: Fixture, catalogue: string, id: string, actor: IssueTestUser = f.admin) {
  const deadline = Date.now() + 180_000;
  do {
    const job = await response<ComponentTransfer>(await f.request(actor, catalogue + '/transfers/' + id), 200);
    if (job.state === 'completed') return job;
    assert.notEqual(job.state, 'failed', 'Component transfer failed');
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail('Component transfer did not complete within 180s');
}
