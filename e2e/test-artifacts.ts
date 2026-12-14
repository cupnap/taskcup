import {test as playwright} from '@playwright/test';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';

export const test = playwright.extend<{traceScratch: void}>({
  traceScratch: [async ({}, use, info) => {
    if (process.env.E2E_OUTPUT_DIR) {
      // Playwright 1.60 keeps the uncompressed browser resources until worker exit.
      // This worker has finished merging the previous test's trace before it starts
      // this fixture. A fresh test context records into the same scratch directory.
      const traces = join(info.project.outputDir, '.playwright-artifacts-' + info.workerIndex, 'traces');
      await rm(traces, {recursive: true, force: true});
    }
    await use();
  }, {auto: true}],
});
