const {execFileSync} = require('node:child_process');
const {copyFileSync,mkdirSync,readdirSync,writeFileSync} = require('node:fs');
const {dirname, join} = require('node:path');
const {downloadAndUnzipVSCode, runTests} = require('@vscode/test-electron');

async function run() {
  const root = process.env.TASKCUP_VSCODE_TEST_DIR;
  const workspace = join(root, 'workspace');
  const profile = join(root, 'profile');
  mkdirSync(workspace);
  mkdirSync(join(profile,'User'),{recursive:true});
  writeFileSync(join(profile,'User','settings.json'),JSON.stringify({
    'update.mode':'none','extensions.autoCheckUpdates':false,'extensions.autoUpdate':false,
    'telemetry.telemetryLevel':'off','workbench.enableExperiments':false,'git.autofetch':false,
  }));
  execFileSync('git', ['init', '-b', 'main', workspace]);
  execFileSync('git', ['-c', 'user.name=Taskcup', '-c', 'user.email=test@example.test',
    'commit', '--allow-empty', '-m', 'Initial commit'], {cwd:workspace});
  const executable = await downloadAndUnzipVSCode('1.96.4');
  const cli = join(dirname(executable), 'bin', 'code');
  const launchArgs = ['--no-sandbox', '--disable-gpu', '--password-store=basic',
    '--extensions-dir', join(root, 'extensions'), '--user-data-dir', profile,
    '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust'];
  execFileSync(cli, [...launchArgs, '--install-extension', process.env.TASKCUP_VSCODE_ASSET], {stdio:'inherit'});
  const directory = readdirSync(join(root,'extensions')).find(name=>name.startsWith('taskcup.taskcup-'));
  if (!directory) throw new Error('The Taskcup VSIX was not installed');
  const extension = join(root,'extensions',directory);
  const suite = join(extension,'taskcup-test-suite.cjs');
  copyFileSync('/work/clients/vscode/test/suite.cjs',suite);
  await runTests({vscodeExecutablePath:executable, extensionTestsPath:suite, extensionDevelopmentPath:extension,
    launchArgs:[...launchArgs,workspace]});
}

run().catch(error=>{
  console.error(error.message);
  process.exitCode=1;
});
