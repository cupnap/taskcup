import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const databaseTool = fileURLToPath(new URL('./pg-external.mjs', import.meta.url));

function checkDatabase(url) {
  return spawnSync(process.execPath, [databaseTool, 'check'], {
    encoding: 'utf8', env: { ...process.env, DATABASE_URL: url },
  });
}

test('external restore uses a dedicated PostgreSQL database', () => {
  assert.equal(checkDatabase('postgresql://taskcup:release%21password@database.example.test/site?sslmode=verify-full').status, 0);
  for (const database of ['postgres', '%70ostgres', 'template0', 'template1']) {
    const result = checkDatabase('postgresql://taskcup:release%21password@database.example.test/' + database);
    assert.equal(result.status, 1, database + ' must be reserved for PostgreSQL');
    assert.doesNotMatch(result.stderr, /release|database\.example\.test/);
  }
});

test('external migrations and backups cannot select different connections from the same URL', () => {
  const url = 'postgresql://taskcup:release%21password@database.example.test/site';
  for (const query of ['host=other.example.test', 'port=5544', 'user=another', 'ssl=1',
    'sslmode=verify-full&sslmode=disable', 'sslmode=verify-full&password=one&password=two']) {
    const result = checkDatabase(url + '?' + query);
    assert.equal(result.status, 1, 'URL option is ambiguous: ' + query.split('=', 1)[0]);
    assert.doesNotMatch(result.stderr, /release|database\.example\.test/);
  }
});

test('external PostgreSQL commands require the isolated client runtime', t => {
  const runtime = mkdtempSync(join(tmpdir(), 'taskcup-pg-client-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  writeFileSync(join(runtime, 'psql'), '#!/bin/sh\necho isolated-client\n', { mode: 0o700 });
  const run = bin => spawnSync(process.execPath, [databaseTool, 'psql', '--version'], {
    encoding: 'utf8',
    env: { ...process.env, TASKCUP_PG_BIN: bin, DATABASE_URL: 'postgresql://taskcup@database.example.test/site' },
  });
  const missing = run('');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot use the configured PostgreSQL connection/);
  const isolated = run(runtime);
  assert.equal(isolated.status, 0);
  assert.equal(isolated.stdout, 'isolated-client\n');
});

test('external restore refuses a snapshot from a different database', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'taskcup-external-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const runtime = join(fixture, '1.1.0', 'runtime', 'bin');
  const snapshot = join(fixture, 'snapshot');
  mkdirSync(runtime, { recursive: true });
  mkdirSync(snapshot);
  writeFileSync(join(fixture, 'database.mode'), 'external\n');
  writeFileSync(join(fixture, 'api.env'), 'DATABASE_URL=postgresql://taskcup@database.example.test/site\n');
  writeFileSync(join(snapshot, 'target'), 'another-site\n');
  writeFileSync(join(snapshot, 'dump'), 'fixture\n');
  writeFileSync(join(runtime, 'node'), '#!/bin/sh\ncase "$2" in database-identity) echo site ;; *) exit 99 ;; esac\n',
    { mode: 0o700 });
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const result = spawnSync(driver, ['recover', '1.1.0', snapshot], {
    encoding: 'utf8', env: { ...process.env, TC_ROOT: fixture, TC_CONFIG: fixture },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /snapshot belongs to another database/i);
});

test('Linux install refuses foreign paths and accepts an interrupted first install', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'taskcup-ownership-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const env = { ...process.env, TC_ROOT: join(fixture, 'opt'), TC_CONFIG: join(fixture, 'etc'), TC_DATA: join(fixture, 'data') };
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const inspect = () => spawnSync(driver, ['inspect-installation', '1.1.0'], { encoding: 'utf8', env });
  mkdirSync(env.TC_ROOT);
  writeFileSync(join(env.TC_ROOT, 'foreign'), 'keep');
  assert.match(inspect().stderr, /opt\/taskcup belongs to a different installation/i);
  rmSync(join(env.TC_ROOT, 'foreign'));
  mkdirSync(env.TC_DATA);
  assert.match(inspect().stderr, /var\/lib\/taskcup belongs to a different installation/i);
  rmSync(env.TC_DATA, { recursive: true });
  mkdirSync(env.TC_CONFIG + '.taskcup-previous');
  assert.match(inspect().stderr, /etc\/taskcup belongs to a different installation/i);
  rmSync(env.TC_CONFIG + '.taskcup-previous', { recursive: true });
  assert.equal(inspect().status, 0, 'an empty release directory is recoverable');
  writeFileSync(join(env.TC_ROOT, '.backend-new'), 'linux\n');
  assert.equal(inspect().status, 0, 'an interrupted backend marker is recoverable');
  writeFileSync(join(env.TC_ROOT, '.backend-new'), 'docker\n');
  assert.match(inspect().stderr, /opt\/taskcup belongs to a different installation/i);
});

test('Linux services wait for recovery after a reboot interrupts a transaction', () => {
  for (const service of ['api', 'backup', 'caddy', 'extract', 'web']) {
    const path = new URL('./systemd/taskcup-' + service + '.service', import.meta.url);
    const unit = readFileSync(path, 'utf8');
    assert.match(unit, /^ConditionPathExists=\/opt\/taskcup\/\.running$/m, service);
    assert.match(unit, /^ConditionPathExists=\/run\/taskcup-deployment$/m, service);
  }
});

test('the native backup worker uses the isolated PostgreSQL runtime', () => {
  const unit = readFileSync(new URL('./systemd/taskcup-backup.service', import.meta.url), 'utf8');
  assert.match(unit, /^Environment=PATH=\/opt\/taskcup\/postgres\/bin:\/usr\/bin:\/bin$/m);
});

test('native archive writers can create shared setgid directories', () => {
  for (const service of ['api', 'backup']) {
    const unit = readFileSync(new URL('./systemd/taskcup-' + service + '.service', import.meta.url), 'utf8');
    assert.match(unit, /^Environment=TASKCUP_SHARED_ARCHIVE_FILES=1$/m);
    assert.doesNotMatch(unit, /^RestrictSUIDSGID=yes$/m, service);
    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
  }
});

test('Linux recovery starts the local database before restoring a snapshot', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'taskcup-recover-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const bin = join(fixture, 'bin');
  const ready = join(fixture, 'postgres-ready');
  const dump = join(fixture, 'dump');
  mkdirSync(bin);
  writeFileSync(join(fixture, 'database.mode'), 'local\n');
  writeFileSync(join(fixture, 'database.env'), 'TASKCUP_POSTGRES_PORT=55432\n');
  writeFileSync(dump, 'fixture dump\n');
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh
[ "$*" = 'start taskcup-postgres@'"postgres.service" ] && touch "$FIXTURE_READY"
`, { mode: 0o700 });
  writeFileSync(join(bin, 'runuser'), `#!/bin/sh
if [ ! -f "$FIXTURE_READY" ]; then
  echo 'PostgreSQL was still stopped at recovery' >&2
  exit 1
fi
case "$4" in */pg_restore) cat ;; esac
`, { mode: 0o700 });
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const result = spawnSync(driver, ['recover', '1.1.0', dump], {
    encoding: 'utf8',
    env: { ...process.env, TC_ROOT: fixture, TC_CONFIG: fixture, FIXTURE_READY: ready, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'fixture dump\n');
});

test('Linux proxy options reject URL paths, certificate flags and reserved ports before system checks', t => {
  const bundle = mkdtempSync(join(tmpdir(), 'taskcup-native-'));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  copyFileSync(new URL('./install.sh', import.meta.url), join(bundle, 'install.sh'));
  writeFileSync(join(bundle, 'VERSION'), '1.1.0\n');
  const run = (...args) => spawnSync('bash', [join(bundle, 'install.sh'), ...args], { encoding: 'utf8' });
  assert.match(run('--help').stdout, /--behind-proxy.*--proxy-port/);
  assert.match(run('--behind-proxy', '--domain', 'site.example/tasks').stderr, /separate subdomain/i);
  assert.match(run('--behind-proxy', '--tls', 'internal').stderr, /TLS.*proxy/i);
  for (const port of ['0', '80', '443', '3000', '8081', '65536', '12345678901234567']) {
    assert.match(run('--behind-proxy', '--proxy-port', port).stderr, /proxy port/i, port);
  }
});

test('Linux proxy preflight detects an occupied HTTP port before changing the system', async t => {
  const listener = createServer();
  t.after(() => listener.close());
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const port = String(listener.address().port);
  const result = spawnSync(driver, ['check-edge-ports', '1.1.0', 'proxy', port], {
    encoding: 'utf8', env: { ...process.env, TC_ROOT: '', TC_CONFIG: '', TC_DATA: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`proxy port ${port} is already in use`, 'i'));
});

test('private bind ports reject a foreign listener', async t => {
  const listener = createServer();
  t.after(() => listener.close());
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const port = String(listener.address().port);
  const result = spawnSync(driver, ['check-private-ports', '1.1.0', 'local', port, '8080', '8081', '55432', '55433'], {
    env: { ...process.env, TC_ROOT: '', TC_CONFIG: '', TC_DATA: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /API port .* already in use/i);
});

test('native preflight rejects a pre-existing, unowned service account', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'taskcup-account-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(join(fixture, 'getent'), '#!/bin/sh\n[ "$2" = taskcup ] && echo taskcup:x:613:613::/nonexistent:/usr/sbin/nologin\n',
    { mode: 0o700 });
  const driver = fileURLToPath(new URL('./driver', import.meta.url));
  const result = spawnSync(driver, ['check-accounts', '1.1.0'], {
    env: { ...process.env, PATH: fixture + ':' + process.env.PATH, TC_ROOT: fixture, TC_CONFIG: '', TC_DATA: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /account taskcup belongs to another installation/i);
});

test('native bootstrap invokes automatic recovery before the edge can start', () => {
  const services = new URL('./systemd/', import.meta.url);
  const boot = readFileSync(new URL('taskcup-boot.service', services), 'utf8');
  assert.match(boot, /^ExecStart=\/opt\/taskcup\/taskcup boot$/m);
  const edge = readFileSync(new URL('taskcup-caddy.service', services), 'utf8');
  assert.match(edge, /^ConditionPathExists=\/run\/taskcup-deployment$/m);
  assert.match(edge, /^MemoryMax=\d+M$/m);
  assert.match(edge, /^LimitNOFILE=\d+$/m);
});
