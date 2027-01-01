import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const shortestInterval = 10;

function seconds(duration) {
  const units = {h: 3600, m: 60, s: 1, ms: 0.001, us: 0.000001};
  return [...duration.matchAll(/([\d.]+)(ms|us|h|m|s)/g)].reduce((total, [, value, unit]) => total + value * units[unit], 0);
}

function healthchecks(source) {
  const lines = source.split('\n');
  return lines.flatMap((line, index) => {
    const indent = /^( *)healthcheck:(?: *&[\w-]+)? *(?:#.*)?$/.exec(line)?.[1].length;
    if (indent === undefined) return [];
    const rest = lines.slice(index + 1);
    const end = rest.findIndex(next => next.trim() && next.search(/\S/) <= indent);
    const body = (end < 0 ? rest : rest.slice(0, end)).join('\n');
    const value = name => new RegExp(`^ *${name}: *["']?([\\w.]+)`, 'm').exec(body)?.[1];
    return [{line: index + 1, interval: value('interval'), startPeriod: value('start_period'), startInterval: value('start_interval')}];
  });
}

// Docker checks every 30 seconds when no interval is set.
function frequentChecks(source) {
  return healthchecks(source).filter(({interval}) => interval && seconds(interval) < shortestInterval).map(({line}) => line);
}

test('finds health checks that keep an idle installation busy', () => {
  const check = (...settings) => ['x:', '  healthcheck:', '    test: [CMD, true]', ...settings.map(line => '    ' + line), '  image: x'].join('\n');
  assert.deepEqual(frequentChecks(check('interval: 2s')), [2]);
  assert.deepEqual(frequentChecks(check('interval: "500ms"')), [2]);
  assert.deepEqual(frequentChecks(check('interval: 30s', 'start_interval: 2s')), []);
  assert.deepEqual(frequentChecks(check('interval: 1m30s')), []);
  assert.deepEqual(frequentChecks(check('timeout: 3s')), []);
});

test('shipped Compose files check health rarely after a fast start', async () => {
  const installer = (await readdir(new URL('packaging/installer/', root)))
    .filter(file => /\.ya?ml(?:\.in)?$/.test(file)).map(file => 'packaging/installer/' + file);
  let total = 0;
  for (const file of [...installer, 'docker/production/compose.yaml']) {
    const source = await readFile(new URL(file, root), 'utf8');
    assert.deepEqual(frequentChecks(source), [], file);
    for (const {line, startPeriod, startInterval} of healthchecks(source)) {
      assert.ok(startPeriod && startInterval, `${file}:${line} needs start_period and start_interval for a fast start`);
      total += 1;
    }
  }
  assert.ok(total > 0);
});
