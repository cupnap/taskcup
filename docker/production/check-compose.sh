#!/bin/sh
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
export TASKCUP_VERSION=9.8.7 DATABASE_URL='postgresql://taskcup@postgres/taskcup?sslmode=verify-full'
export APP_ORIGIN=https://taskcup.example.test TASKCUP_SECRET_ACTIVE_KEY=test TASKCUP_SECRET_KEYS=test:fixture
export TASKCUP_TLS_PEM=/dev/null
compose() {
  docker compose --env-file /dev/null -f "$here/compose.yaml" "$@"
}
for profile in extract backup postgres; do
  compose config --profiles | grep -Fxq "$profile" || {
    echo "Missing production Compose profile: $profile" >&2
    exit 1
  }
done
compose --profile '*' config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import {readFileSync} from "node:fs";
  const {services} = JSON.parse(readFileSync(0, "utf8"));
  for (const [service, image] of Object.entries({
    migrate:"api", "api-a":"api", "api-b":"api", "web-a":"web", "web-b":"web",
    postgres:"postgres", "backup-db":"postgres", extract:"extract", "site-backup":"backup",
  })) {
    assert.equal(services[service].image, "ghcr.io/cupnap/taskcup-"+image+":9.8.7", service);
    assert.equal(services[service].build, undefined, service+" pulls by default");
  }
  const {extract} = services;
  assert.equal(extract.network_mode, "none");
  assert.equal(extract.read_only, true);
  assert.deepEqual(extract.cap_drop, ["ALL"]);
  assert.deepEqual(extract.security_opt, ["no-new-privileges:true"]);
  assert.ok(extract.mem_limit && extract.pids_limit);
  assert.deepEqual(extract.volumes.map(({type,source})=>[type,source]), [["volume","extract-socket"]]);
  assert.ok(services["api-a"].volumes.some(v=>v.source==="extract-socket" && v.read_only));
  assert.deepEqual(Object.keys(services["backup-db"].networks), ["backup-verification"]);
  for (const name of ["migrate", "api-a", "api-b", "web-a", "web-b", "edge", "extract", "site-backup"]) {
    assert.equal(services[name].init, true, name+" needs docker-init");
  }
  for (const [name, service] of Object.entries(services)) {
    assert.ok(!service.privileged && !service.devices?.length, name);
  }
  assert.deepEqual(Object.keys(services.migrate.environment).sort(), ["DATABASE_URL", "TASKCUP_SECRET_ACTIVE_KEY", "TASKCUP_SECRET_KEYS"]);
  assert.deepEqual(services.migrate.volumes.map(v=>v.target), ["/run/taskcup/postgres-ca.pem"]);
  console.log("Published image defaults, optional profiles and extractor isolation verified");
'
TASKCUP_API_A_IMAGE=registry.example.test/other:1.0.0 \
  docker compose --env-file /dev/null -f "$here/compose.build.yaml" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import {readFileSync} from "node:fs";
  const {services} = JSON.parse(readFileSync(0, "utf8"));
  for (const target of ["api", "web", "postgres", "extract", "backup"]) {
    assert.ok(Object.values(services).some(s=>s.build?.target===target &&
      s.build.dockerfile==="docker/production/Dockerfile" && s.image==="taskcup-"+target+":local"), target);
  }
  console.log("Local Compose builds use all five production Dockerfile targets");
'
