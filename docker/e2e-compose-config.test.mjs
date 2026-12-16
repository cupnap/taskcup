import assert from 'node:assert/strict';
import test from 'node:test';

const fixtures = ['ai-fixture', 'confluence-e2e', 'figma-e2e', 'greenmail', 'incidents-fixture',
  'loom-e2e', 'peer-fixture', 'plugin-comments', 'push-fixture', 'slack-fixture', 'vcs-gitlab', 'webhook-receiver'];

for (const variant of ['BASE', 'FULL', 'REVERSED']) {
  test(`e2e Compose ${variant.toLowerCase()} keeps every outbound fixture host`, () => {
    const hosts = process.env[`TASKCUP_E2E_ALLOWLIST_${variant}`]?.split(',');
    assert.deepEqual(hosts?.sort(), fixtures);
  });
}
