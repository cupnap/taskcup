import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {IssueConfigMigration} from '@taskcup/shared';
import {issueFixture, response} from '../issues-fixture';

export const issueConfigRoot = '/admin/issue-config';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

export async function waitForIssueConfigMigration(f: Fixture, migrationId: string, person = f.outsider) {
  const path = issueConfigRoot + '/migrations/' + migrationId;
  const deadline = Date.now() + 300_000;
  do {
    const job = await response<IssueConfigMigration>(await f.request(person, path), 200);
    if (job.state === 'completed') return job;
    assert.notEqual(job.state, 'failed', JSON.stringify(job));
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail('Issue configuration migration did not complete');
}
