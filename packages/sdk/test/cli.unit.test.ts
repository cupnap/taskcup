import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import manifest from '../package.json';

it('advertises the installed Taskcup command in CLI help', async () => {
  const command = 'taskcup';
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const {stdout} = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--help']);
  expect(manifest.bin).toMatchObject({[command]: './dist/cli.js'});
  expect(stdout).toContain(`${command} list`);
  expect(stdout).toContain(`${command} call`);
  expect(stdout).toContain(`${command} generate`);
});
