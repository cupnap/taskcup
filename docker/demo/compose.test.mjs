import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const file = fileURLToPath(new URL('./taskcup-demo.yaml', import.meta.url));
const version = '9.8.7';
const origin = 'https://demo.example.test';
const env = {...process.env, TASKCUP_VERSION:version, APP_ORIGIN:origin};

function render() {
  assert.ok(existsSync(file), 'A standalone demo Compose file is available');
  return JSON.parse(execFileSync('docker', ['compose', '-f', file, 'config', '--format', 'json'], {env, encoding:'utf8'}));
}

test('demo uses release images, generated credentials and a startup check for demo support', () => {
  const {services} = render();
  for (const service of ['api', 'web', 'postgres']) {
    assert.equal(services[service].image, `ghcr.io/cupnap/taskcup-${service}:${version}`);
  }
  assert.equal(services.migrate.image, services.api.image);
  assert.equal(services.api.environment.TASKCUP_DEMO, '1');
  assert.equal(services.api.environment.APP_ORIGIN, origin);
  assert.equal(services.api.environment.COOKIE_SECURE, 'true');
  assert.equal(services.api.depends_on.migrate.condition, 'service_completed_successfully');
  assert.equal(services.postgres.depends_on.secrets.condition, 'service_completed_successfully');
  assert.equal(services.secrets.network_mode, 'none');
  assert.match(services.secrets.entrypoint.join(' '), /openssl rand/);
  assert.match(services.api.healthcheck.test.join(' '), /\/api\/demo\?lang=en/);
  assert.equal(services.edge.depends_on.api.condition, 'service_healthy');
  assert.ok(!services.extract);
});

test('demo fits a two-core host with 4 GiB and publishes only the loopback proxy', () => {
  const {services, networks} = render();
  let memory = 0;
  let cpus = 0;
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.init, true, name);
    assert.ok(Number(service.mem_limit) > 0, name);
    assert.ok(Number(service.cpus) > 0, name);
    assert.equal(service.privileged, undefined, name);
    assert.equal(service.devices, undefined, name);
    memory += Number(service.mem_limit);
    cpus += Number(service.cpus);
    if (name !== 'edge') assert.equal(service.ports, undefined, name);
  }
  assert.ok(memory <= 4 * 1024 ** 3, memory);
  assert.ok(cpus <= 2, cpus);
  assert.equal(services.edge.ports.length, 1);
  assert.equal(services.edge.ports[0].host_ip, '127.0.0.1');
  for (const name of ['api', 'migrate', 'postgres', 'web']) {
    assert.ok(Object.keys(services[name].networks).length > 0, name);
    for (const network of Object.keys(services[name].networks)) assert.equal(networks[network].internal, true, network);
  }
});

test('demo proxy replaces forwarding headers and keeps admission and crawling private', () => {
  const {services} = render();
  const edge = services.edge.entrypoint.join(' ').replaceAll('$$', '$');
  assert.equal(services.api.environment.TRUSTED_PROXY_HOST, 'edge');
  assert.match(edge, /trusted_proxies static \{\$TASKCUP_DEMO_PROXY_CIDR\}/);
  assert.match(edge, /trusted_proxies_strict/);
  assert.match(edge, /header_up X-Forwarded-For \{client_ip\}/);
  assert.match(edge, /header_up -X-Taskcup-Network-Probe/);
  assert.match(edge, /respond @admission 403/);
  assert.match(edge, /X-Robots-Tag "noindex, nofollow"/);
  assert.match(edge, /^  log \{\n    output discard\n  \}/m);
  assert.doesNotMatch(edge, /^    log\b/m);
});

test('running edge trusts the configured peer and strips spoofed public probe headers', {
  skip: process.env.TASKCUP_DEMO_EDGE_CHECKS !== '1',
}, () => {
  const {edge} = render().services;
  const commands = edge.entrypoint[2].replaceAll('$$', '$');
  const configure = commands.slice(0, commands.indexOf('exec caddy run'));
  const run = `${configure}
cat >>/tmp/Caddyfile <<'STUB'
http://:3000 {
  respond "{http.request.header.X-Forwarded-For}|{http.request.header.X-Taskcup-Network-Probe}" 200
}
STUB
caddy validate --config /tmp/Caddyfile --adapter caddyfile >&2
caddy run --config /tmp/Caddyfile --adapter caddyfile &
trap 'kill "$!"' EXIT
for i in 1 2 3 4 5; do
  if wget -qO- --header 'Host: demo.example.test' --header 'X-Forwarded-For: 192.0.2.19, 198.51.100.8' \
      --header 'X-Taskcup-Network-Probe: 1' http://127.0.0.1:8080/api/demo 2>/dev/null; then break; fi
  sleep 0.2
done
printf '\\n'
wget -qO- --header 'X-Forwarded-For: 198.51.100.8' http://127.0.0.1:8081/api/policies/admission
`;
  for (const [trustedPeer, client] of [['127.0.0.2/32','127.0.0.1'], ['127.0.0.1/32','198.51.100.8']]) {
    const output = execFileSync('docker', [
      'run', '--rm', '--init', '--pull=never', '--network=none', '--add-host=api:127.0.0.1',
      '--read-only', '--cap-drop=ALL', '--cpus=0.25', '--memory=160m', '--tmpfs=/tmp',
      '--env', 'APP_ORIGIN='+origin, '--env', 'TASKCUP_DEMO_PROXY_CIDR='+trustedPeer,
      '--env', 'TASKCUP_DEMO_CLIENT_IP_HEADER=X-Forwarded-For', '--entrypoint=sh', edge.image, '-ec', run,
    ], {encoding:'utf8'});
    assert.equal(output, `${client}|\n198.51.100.8|1`);
  }
});
