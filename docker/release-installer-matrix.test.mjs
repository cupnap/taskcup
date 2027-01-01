import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const job = (workflow, name) => workflow.split(/^ {2}(?=[a-z-]+:$)/m).find(part => part.startsWith(name + ':'));

test('the release checks every installer scenario before the draft', async () => {
  const [workflow, system] = await Promise.all([read('.github/workflows/release.yml'), read('packaging/tests/system.sh')]);
  const installerCases = system.slice(system.indexOf('elif [[ $backend == installer ]]'));
  const scenarios = installerCases.match(/TASKCUP_SYSTEM_CASES:-'([^']+)'/)[1].split(' ');
  const matrix = [...job(workflow, 'installer-tests').matchAll(/^ {10}- (\S+)$/gm)].map(([, scenario]) => scenario);
  assert.deepEqual(matrix.sort(), ['local', ...scenarios].sort());
  assert.match(job(workflow, 'draft'), /^ {4}needs: \[.*\binstaller-tests\b.*\]$/m);
});
