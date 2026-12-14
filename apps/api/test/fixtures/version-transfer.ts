import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {VersionTransfer} from '@taskcup/shared';
import {response, type issueFixture} from '../issues-fixture';

export async function waitForVersionTransfer(
  f: Pick<Awaited<ReturnType<typeof issueFixture>>, 'request' | 'admin'>,
  path: string, id: string, timeout = 5000,
) {
  const deadline = Date.now() + timeout;
  do {
    const transfer = await response<VersionTransfer>(await f.request(f.admin, path + '/transfers/' + id), 200);
    if (transfer.state === 'completed') return transfer;
    assert.notEqual(transfer.state, 'failed', 'Version transfer failed');
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Version transfer did not complete');
}
