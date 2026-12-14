import {defineConfig} from '@playwright/test';
import {join} from 'node:path';

export default defineConfig({
  testDir:'./test',testMatch:'outlook.browser.ts',workers:1,reporter:'line',
  outputDir:join(process.env.EVIDENCE_DIR??'/tmp/taskcup-evidence','client-playwright'),
});
