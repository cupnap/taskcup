import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const reviewProbeName = /^zz-.*review|probe/;

test('review probe names are distinct from permanent review tests', () => {
  for (const name of ['zz-size-review.api.test.ts', 'zz-review-journal.perf.ts', 'upgrade-probe.sql']) {
    assert.match(name, reviewProbeName);
  }
  for (const name of ['worklog-review.perf.ts', 'review-queue.api.test.ts', 'zz-order.api.test.ts']) {
    assert.doesNotMatch(name, reviewProbeName);
  }
});

test('application test trees contain no review probe files', async () => {
  const apps = fileURLToPath(new URL('../apps/', import.meta.url));
  const probes = [];
  for (const app of await readdir(apps, {withFileTypes: true})) {
    if (!app.isDirectory()) continue;
    const appPath = join(apps, app.name);
    const entries = await readdir(appPath, {withFileTypes: true});
    if (!entries.some(entry => entry.name === 'test' && entry.isDirectory())) continue;
    const files = await readdir(join(appPath, 'test'), {recursive: true, withFileTypes: true});
    for (const file of files) {
      if (!file.isDirectory() && reviewProbeName.test(file.name)) {
        probes.push(join('apps', relative(apps, file.parentPath), file.name));
      }
    }
  }
  assert.deepEqual(probes.sort(), [], 'Keep review probes in the evidence directory');
});
