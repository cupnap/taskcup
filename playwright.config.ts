import { defineConfig } from '@playwright/test';

const firstRun = /\/lifecycle\.spec\.ts$/;
const administrators = /\/administrators\.setup\.ts$/;
const specs = (names: string[]) => names.map(name => '**/' + name + '.spec.ts');

const instanceWide = specs([
  // Shared fixture state and fixed plugin installation keys.
  'mail', 'mail-ui', 'vcs', 'plugins', 'plugins-perf', 'plugin-ecosystem', 'integration-workflows',
  'ai', 'ai-agents-automation', 'ai-agents', 'ai-agent-runtime', 'ai-chat', 'ai-drafts',
  'push-admin', 'push-settings', 'push-worker',
  // Singleton settings for their respective features.
  'automation-retention', 'devops', 'export-issues', 'filter-subscriptions', 'links', 'goals',
]);

const exclusive = specs([
  // Changes to admission, identity, default settings, queues or quotas reach other projects and sessions.
  'security', 'issue-config', 'board-composition', 'sso-mail', 'policies', 'policies-visitor', 'policies-network',
  'admin-settings', 'project-key-policy', 'site-announcement', 'mcp-consent', 'teams-hierarchy', 'forms-collector',
  'audit-detection', 'api-limits-recovery', 'api-limits', 'automation-limits', 'directory-management',
  'site-export', 'site-project-export-large', 'site-project-export-transport',
]);

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  outputDir: process.env.E2E_OUTPUT_DIR ?? 'test-results',
  preserveOutput: 'failures-only',
  reporter: process.env.E2E_OUTPUT_DIR
    ? [['./docker/e2e-artifacts.ts'], [process.env.CI ? 'dot' : 'list']]
    : [[process.env.CI ? 'dot' : 'list']],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    viewport: {width: 1440, height: 960},
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  workers: Number(process.env.E2E_WORKERS ?? 4),
  projects: [
    { name: 'first-run', testMatch: firstRun, teardown: 'exclusive' },
    { name: 'administrators', testMatch: administrators, dependencies: ['first-run'] },
    { name: 'instance-wide', testMatch: instanceWide, dependencies: ['administrators'], workers: 1 },
    { name: 'isolated', testIgnore: [firstRun, administrators, ...instanceWide, ...exclusive], dependencies: ['administrators'] },
    { name: 'exclusive', testMatch: exclusive, workers: 1 },
  ],
});
