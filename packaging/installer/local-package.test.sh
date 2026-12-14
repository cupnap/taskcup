#!/usr/bin/env bash
set -euo pipefail

file=${1:?Usage: local-package.test.sh TASKCUP-LOCAL.YAML VERSION}
version=${2:?Usage: local-package.test.sh TASKCUP-LOCAL.YAML VERSION}
[[ -s $file ]] || { echo 'local-package: release is missing taskcup-local.yaml' >&2; exit 1; }

unset TASKCUP_LOCAL_PORT
compose=(docker compose --env-file /dev/null -f "$file")
config=$("${compose[@]}" config --format json)
node - "$version" 3<<< "$config" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const version = process.argv[2];
const {services} = JSON.parse(fs.readFileSync(3, 'utf8'));
const images = new Set();
const bindings = [];
for (const service of Object.values(services)) {
  assert.ok(service.init === true, 'missing container init');
  assert.ok(!service.privileged && !service.devices && !service.build, 'unexpected host dependency');
  assert.notEqual(service.network_mode, 'host', 'unexpected host networking');
  assert.ok(!service.configs && !service.secrets, 'expected named volumes only');
  assert.ok((service.volumes ?? []).every(volume => volume.type === 'volume'), 'expected named volumes only');
  if (service.image.startsWith('ghcr.io/cupnap/taskcup-')) {
    assert.ok(service.image.endsWith(':' + version), 'wrong image version in ' + service.image);
    images.add(service.image.split('/').at(-1).split(':')[0]);
  }
  bindings.push(...(service.ports ?? []));
}
assert.ok(['taskcup-api', 'taskcup-postgres', 'taskcup-web', 'taskcup-extract', 'taskcup-backup']
  .every(image => images.has(image)), 'missing an application or worker release image');
assert.match(services.edge.image, /@sha256:[0-9a-f]{64}$/);
assert.match(services.secrets.image, /@sha256:[0-9a-f]{64}$/);
assert.ok(services.postgres.entrypoint.join(' ').includes('taskcup-postgres-tls'), 'expected release database initializer');
assert.ok(services.postgres.healthcheck.test.join(' ').includes('taskcup-postgres-health'), 'expected release database readiness');
assert.ok(!services['database-init'], 'duplicate PostgreSQL initializer');
assert.equal(bindings.length, 1, 'expected a single published port');
assert.equal(bindings[0].host_ip, '127.0.0.1');
assert.equal(bindings[0].published, '8080');
JS
[[ $(TASKCUP_LOCAL_PORT=18088 "${compose[@]}" config --format json |
  node -p "JSON.parse(require('node:fs').readFileSync(0,'utf8')).services.edge.ports[0].published") == 18088 ]]
echo 'local-package: pinned images, named volumes, container init and one configurable loopback port'
