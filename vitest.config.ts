import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {include:['apps/web/**/*.unit.test.{ts,tsx}', 'packages/**/*.unit.test.ts', 'docker/*.unit.test.ts'],maxWorkers:1},
  esbuild: {jsx:'automatic'},
});
