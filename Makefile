.DEFAULT_GOAL := up
COMPOSE := docker compose
CPUQ := $(shell command -v cpuq)
queue = $(if $(CPUQ),cpuq run $(1) --)
QUEUE := $(call queue)
TEST_WORKERS ?= 6
UNIT_TEST_FILTER ?=
TEST_QUEUE = $(call queue,--cpus $(TEST_WORKERS))
TEST_DB_VOLUME_RM = docker volume ls -q --filter label=com.docker.compose.volume=test-db-data --filter label=com.docker.compose.project=$$($(COMPOSE) config --format json | jq -r .name) | xargs -r docker volume rm
RUN := $(COMPOSE) run --rm --no-deps tools
export LOCAL_UID := $(shell id -u)
export LOCAL_GID := $(shell id -g)
export EVIDENCE_DIR ?= $(CURDIR)/out/evidence
export MAIL_TEST_PKI ?= $(EVIDENCE_DIR)/greenmail-pki
MAIL_API_TESTS = $(filter test/*.api.test.ts test/mail-%.api.test.ts,$(API_TESTS))
S3_API_TESTS = $(filter apps/api/test/issues-attachment-s3.api.test.ts,$(wildcard $(addprefix apps/api/,$(API_TESTS))))
MAIL_PERF_TESTS = $(filter test/*.perf.ts test/mail-%.perf.ts,$(PERF_TESTS))
AI_PERF_TESTS = $(filter test/*.perf.ts test/ai-collaboration.perf.ts,$(PERF_TESTS))
PERF_COMPOSE = $(COMPOSE) -f compose.yaml $(if $(MAIL_PERF_TESTS),-f docker/compose.mail-test.yaml) $(if $(AI_PERF_TESTS),-f docker/compose.ai-test.yaml)
OIDC_API_TESTS = $(filter test/*.api.test.ts test/sso-oidc%.api.test.ts test/oauth-peer-links%.api.test.ts,$(API_TESTS))
INCIDENT_API_TESTS = $(filter test/*.api.test.ts test/incidents-integrations.api.test.ts,$(API_TESTS))
CRM_API_TESTS = $(filter test/*.api.test.ts test/crm.api.test.ts,$(API_TESTS))
PEER_API_TESTS = $(filter test/*.api.test.ts test/peer-sync.api.test.ts,$(API_TESTS))
DNS_API_TESTS = $(filter test/*.api.test.ts test/sso-dns%.api.test.ts,$(API_TESTS))
DIRECTORY_API_TESTS = $(filter test/*.api.test.ts test/directory-sync-connectors%.api.test.ts,$(API_TESTS))
SLACK_API_TESTS = $(filter test/*.api.test.ts test/chat-*.api.test.ts test/chat-slack%.api.test.ts,$(API_TESTS))
AI_API_TESTS = $(filter test/*.api.test.ts test/ai-%.api.test.ts,$(API_TESTS))
TEAMS_API_TESTS = $(filter test/*.api.test.ts test/chat-*.api.test.ts test/chat-teams%.api.test.ts,$(API_TESTS))
CONFLUENCE_API_TESTS = $(filter test/*.api.test.ts ../../plugins/confluence/integration.test.ts,$(API_TESTS))
PUSH_API_TESTS = $(filter test/*.api.test.ts test/push.api.test.ts test/push-%.api.test.ts,$(API_TESTS))
EXTRACT_API_TESTS = $(filter test/*.api.test.ts test/security-detect%.api.test.ts,$(API_TESTS))
OCR_API_TESTS = $(filter test/*.api.test.ts test/security-detect-ocr%.api.test.ts,$(API_TESTS))
API_COMPOSE = $(COMPOSE) -f compose.yaml $(if $(MAIL_API_TESTS),-f docker/compose.mail-test.yaml) $(if $(OIDC_API_TESTS),-f docker/compose.oidc-test.yaml) $(if $(DNS_API_TESTS),-f docker/compose.dns-test.yaml) $(if $(S3_API_TESTS),-f docker/compose.s3-test.yaml) $(if $(DIRECTORY_API_TESTS),-f docker/compose.directory-test.yaml) $(if $(SLACK_API_TESTS),-f docker/compose.chat-slack-test.yaml) $(if $(TEAMS_API_TESTS),-f docker/compose.teams-test.yaml) $(if $(AI_API_TESTS),-f docker/compose.ai-test.yaml) $(if $(INCIDENT_API_TESTS),-f docker/compose.incidents-test.yaml) $(if $(CRM_API_TESTS),-f docker/compose.crm-test.yaml) $(if $(PEER_API_TESTS),-f docker/compose.peer-test.yaml) $(if $(EXTRACT_API_TESTS),-f docker/compose.extract-test.yaml) $(if $(OCR_API_TESTS),-f docker/compose.ocr-test.yaml --profile ocr) $(if $(PUSH_API_TESTS),-f docker/compose.push-test.yaml) $(if $(CONFLUENCE_API_TESTS),-f plugins/confluence/compose.test.yaml)
E2E_TESTS ?=
export E2E_WORKERS ?= 4
export E2E_SCREENSHOTS ?= 0
# Timing budgets hold only for a spec that runs alone.
export E2E_MEASURE_PERF ?= $(if $(strip $(E2E_TESTS)),1,0)
export EMAIL NAME PASSWORD
export ID SUBSCRIBER
API_TEST_FILES := $(patsubst apps/api/%,%,$(wildcard apps/api/test/*.api.test.ts)) ../../plugins/confluence/integration.test.ts ../../plugins/figma/test/figma.api.test.ts
API_SCALE_FILES := $(strip $(file < docker/api-scale-tests.txt))
API_BEHAVIOR_FILES := $(filter-out $(API_SCALE_FILES),$(API_TEST_FILES))
# These files share no runner with the parallel files, even in a mixed explicit selection.
API_EXCLUSIVE_TESTS ?= test/customfields-review.api.test.ts test/customfields-schemes.api.test.ts \
	test/forms-card-plan.api.test.ts test/export-concurrency.api.test.ts test/export-jobs.api.test.ts \
	test/export-jobs-scale.api.test.ts test/mail-bulk.api.test.ts test/query-review-equivalence.api.test.ts \
	test/site-project-archive-downloads.api.test.ts test/site-project-import-locks.api.test.ts
DB_TEST = node test/run-database-tests.mjs
TEST_DATABASE_URL = postgresql://taskcup:test@test-db/taskcup_test
.PHONY: test-import-memory up down logs install migrate seed create-admin lint typecheck test-unit test-api test-api-scale test-api-list test-api-scale-list test-e2e test build

.env:
	@docker/init-env.sh

.PHONY: env-upgrade check-env
env-upgrade: .env
	@docker/init-env.sh upgrade

check-env: .env
	@docker/init-env.sh check

.PHONY: check-dependencies
check-dependencies:
	@test -f node_modules/.modules.yaml || { echo 'Dependencies are missing. Run `make install` first.' >&2; exit 1; }

.PHONY: plugin
export PLUGIN_ACTION PLUGIN_ARCHIVE PLUGIN_KEY PLUGIN_SHA256 PLUGIN_CONSENT PLUGIN_UPDATE_URL PLUGIN_UPDATE_KEY PLUGIN_AUTO_UPDATE PLUGIN_ENVIRONMENT PLUGIN_PROJECT_IDS TASKCUP_URL TASKCUP_TOKEN
plugin: check-dependencies .env
	sh docker/taskcup-plugin.sh

install: .env
	$(QUEUE) $(COMPOSE) build tools postgres
	$(QUEUE) $(RUN) sh -ec 'pnpm install --frozen-lockfile && pnpm --filter @taskcup/api features && pnpm --filter @taskcup/shared build'

up: check-env
	$(MAKE) install plugin-sql-roles
	$(QUEUE) $(COMPOSE) build site-backup
	$(QUEUE) $(COMPOSE) up -d --wait postgres api shared web site-backup
	@$(COMPOSE) exec -T api node docker/setup-url.mjs

# Only the disposable test database cache goes away; data and issue-attachments stay.
down: .env
	$(COMPOSE) --profile '*' down --remove-orphans
	$(TEST_DB_VOLUME_RM)

.PHONY: test-db-reset
test-db-reset: .env
	$(COMPOSE) --profile '*' rm -sf test-db
	$(TEST_DB_VOLUME_RM)

logs: .env
	$(COMPOSE) logs -f --tail=100

# Creates the database roles that isolate plugin SQL storage; needs the PostgreSQL administrator of the server.
# Outside Compose run docker/plugin-sql-roles.sh with PGHOST, PGUSER, PGPASSWORD, PGDATABASE and PLUGIN_SQL_APP_ROLE
# before the first migration, and again with a larger PLUGIN_SQL_ROLES when installs report PLUGIN_SQL_ROLE_UNAVAILABLE.
# After restoring a dump (pg_restore --no-acl, pg_dump -x, a new server or a smaller pool) run it again: it creates
# missing roles and gives every app storage its role and privileges back. The API repairs what it can at startup.
.PHONY: plugin-sql-roles
plugin-sql-roles: check-env
	$(COMPOSE) up -d --wait postgres
	$(COMPOSE) exec -T postgres taskcup-plugin-sql-roles

migrate: plugin-sql-roles
	$(RUN) pnpm --filter @taskcup/api migrate

.PHONY: backup-runtime backup verify-backup restore restore-sandbox test-site-backup perf-site-backup
export BACKUP_FILE BACKUP_FORMAT RESTORE_CONFIRM SITE_SANDBOX SANDBOX_ADMIN_EMAIL SANDBOX_ADMIN_PASSWORD
backup-runtime: check-env
	$(QUEUE) $(COMPOSE) build site-backup
	$(COMPOSE) up -d --wait postgres backup-db

backup: backup-runtime
	$(QUEUE) sh docker/site-backup.sh backup

verify-backup: backup-runtime
	$(QUEUE) sh docker/site-backup.sh verify

restore: backup-runtime
	$(QUEUE) sh docker/site-backup.sh restore

restore-sandbox: backup-runtime
	$(QUEUE) sh docker/site-backup.sh sandbox

test-site-backup: .env
	$(QUEUE) $(COMPOSE) build site-backup
	$(COMPOSE) -f compose.yaml -f docker/compose.s3-test.yaml up -d --wait backup-db test-db attachment-s3
	$(call queue,--cpus 1) $(COMPOSE) -f compose.yaml -f docker/compose.s3-test.yaml run --rm -T --no-deps --entrypoint pnpm -e DATABASE_URL=postgresql://taskcup:test@test-db/taskcup_test -e OUTBOUND_ALLOWLIST=attachment-s3 -e ATTACHMENT_S3_FIXTURE=http://attachment-s3:9010 site-backup --filter @taskcup/api exec tsx --test test/site-backup.integration.ts

perf-site-backup: .env
	$(QUEUE) $(COMPOSE) build site-backup
	$(QUEUE) $(RUN) sh -ec 'pnpm --filter @taskcup/shared build && pnpm --filter @taskcup/api features'
	$(COMPOSE) up -d --wait backup-db test-db
	$(call queue,--cpus $(PERF_CPUS)) $(COMPOSE) run --rm -T --no-deps --entrypoint sh -e DATABASE_URL=postgresql://taskcup:test@test-db/taskcup_test -e PERF_STATS=$(PERF_STATS) site-backup -ec 'cd apps/api && status=0 && { ../../node_modules/.bin/tsx --test --test-concurrency=1 test/site-backup-writes.perf.ts test/site-export-maintenance.perf.ts || status=$$?; } && ../../node_modules/.bin/tsx test/drop-datasets.ts && exit $$status'

seed: migrate
	$(COMPOSE) run --rm --no-deps --env-from-file seed.env.example tools pnpm --filter @taskcup/api seed

create-admin: migrate
	$(COMPOSE) run --rm --no-deps -e EMAIL -e NAME -e PASSWORD tools pnpm --filter @taskcup/api create-admin

.PHONY: reset-ip-allowlist
reset-ip-allowlist: migrate
	$(RUN) pnpm --filter @taskcup/api exec tsx src/modules/policies/reset-ip-allowlist.ts

.PHONY: reset-api-ip-limit
reset-api-ip-limit: migrate
	$(RUN) pnpm --filter @taskcup/api exec tsx src/modules/api-limits/reset-ip-limit.ts

.PHONY: reset-password
reset-password: migrate
	$(COMPOSE) run --rm --no-deps -e EMAIL -e PASSWORD tools pnpm --filter @taskcup/api create-admin reset-password $(if $(filter 1,$(RESET_MFA)),--reset-mfa) $(if $(filter 1,$(SSO_RECOVERY)),--sso-recovery)

.PHONY: test-e2e-compose-config
test-e2e-compose-config: .env
	$(QUEUE) sh docker/e2e-compose-config.sh

.PHONY: test-production-context
test-production-context:
	sh docker/production/check-context.sh

lint: check-dependencies .env test-e2e-compose-config test-production-context
	$(QUEUE) $(RUN) sh -ec 'node --test docker/page-query.test.mjs docker/e2e-screenshots.test.mjs docker/fixture-addresses.test.mjs docker/bilingual-dictionary.test.mjs docker/release-installer-matrix.test.mjs && node docker/fixture-addresses.mjs'
	$(QUEUE) $(RUN) sh -ec 'pnpm --filter @taskcup/api features && node docker/migration-indexes.mjs && node --test docker/letter-spacing.test.mjs docker/logical-directions.test.mjs docker/display-values.test.mjs docker/outbound-client.test.mjs docker/file-picker.test.mjs docker/date-input.test.mjs docker/issue-screen-writes.test.mjs docker/issue-transfer-writes.test.mjs docker/audit-reads.test.mjs docker/job-labels.test.mjs docker/e2e-ui-names.test.mjs docker/dynamic-regex.test.mjs docker/comment-audiences.test.mjs docker/migration-indexes.test.mjs docker/issue-links.test.mjs docker/migration-backfill.test.mjs docker/migration-contract.test.mjs docker/migration-numbers.test.mjs docker/review-probes.test.mjs docker/request-body.test.mjs docker/zod-prototype-keys.test.mjs docker/source-enums.test.mjs docker/source-labels.test.mjs docker/source-assignees.test.mjs docker/api-test-suites.test.mjs docker/large-dataset-guard.test.mjs docker/dockerfile-copy-modes.test.mjs docker/health-intervals.test.mjs && NODE_OPTIONS=--max-old-space-size=7168 pnpm exec eslint . && pnpm exec depcruise --config .dependency-cruiser.cjs apps/api/src'
	$(QUEUE) $(COMPOSE) run --rm --no-deps -T -e E2E_FIXTURES_LINT=1 tools node_modules/.bin/playwright test --list --reporter=./docker/e2e-fixtures.ts

typecheck: check-dependencies .env
	$(QUEUE) $(RUN) sh -ec 'pnpm --filter @taskcup/shared build && pnpm -r run typecheck && pnpm exec tsc -p tsconfig.tools.json'

.PHONY: test-env-upgrade
test-env-upgrade:
	@sh docker/env-upgrade.test.sh

test-unit: check-dependencies .env test-env-upgrade
	$(TEST_QUEUE) $(RUN) sh -ec 'pnpm --filter @taskcup/shared build && pnpm --filter @taskcup/api features && pnpm exec vitest run --maxWorkers=$(TEST_WORKERS) "$$@"$(if $(strip $(UNIT_TEST_FILTER)),, && pnpm exec tsx --test --test-concurrency=$(TEST_WORKERS) clients/test/*.test.ts && cd apps/api && ../../node_modules/.bin/tsx --test --test-concurrency=$(TEST_WORKERS) test/*.unit.test.ts)' sh $(UNIT_TEST_FILTER)

ifeq ($(origin API_TESTS),undefined)
test-api test-api-list: private API_TESTS = $(API_BEHAVIOR_FILES)
test-api-scale test-api-scale-list: private API_TESTS = $(API_SCALE_FILES)
endif

test-api-list test-api-scale-list:
	@$(if $(strip $(API_TESTS)),printf '%s\n' $(API_TESTS),:)

test-api test-api-scale: export TEST_DB_DEFAULT_CLUSTERS = $(TEST_WORKERS)
test-api test-api-scale: check-dependencies .env
	$(if $(strip $(API_TESTS)),,$(error No API tests selected))
	$(if $(filter test-api,$@),$(if $(filter $(API_SCALE_FILES) %.perf.ts,$(API_TESTS)),$(error Large datasets run only through make test-api-scale or make perf: $(filter $(API_SCALE_FILES) %.perf.ts,$(API_TESTS)))))
	$(if $(strip $(MAIL_API_TESTS) $(OIDC_API_TESTS) $(DIRECTORY_API_TESTS) $(INCIDENT_API_TESTS) $(CRM_API_TESTS) $(PEER_API_TESTS) $(PUSH_API_TESTS)),docker/mail-test-pki.sh)
	$(API_COMPOSE) up -d --wait test-db $(if $(MAIL_API_TESTS),greenmail) $(if $(OIDC_API_TESTS),oidc-fixture) $(if $(DNS_API_TESTS),dns-fixture) $(if $(S3_API_TESTS),attachment-s3) $(if $(DIRECTORY_API_TESTS),directory-fixture) $(if $(SLACK_API_TESTS),slack-fixture) $(if $(TEAMS_API_TESTS),teams-fixture) $(if $(AI_API_TESTS),ai-fixture) $(if $(INCIDENT_API_TESTS),incidents-fixture) $(if $(CRM_API_TESTS),crm-fixture) $(if $(PEER_API_TESTS),peer-fixture) $(if $(EXTRACT_API_TESTS),extract) $(if $(OCR_API_TESTS),ocr) $(if $(PUSH_API_TESTS),push-fixture) $(if $(CONFLUENCE_API_TESTS),confluence-fixture)
	$(TEST_QUEUE) $(API_COMPOSE) run --rm --no-deps -e TEST_DATABASE_URL=$(TEST_DATABASE_URL) -e TEST_LARGE_DATASETS=$(if $(filter test-api-scale,$@),1) -e IMPORT_MEMORY_RUN -e IMPORT_MEMORY_WRITE -e IMPORT_MEMORY_CASES tools sh -ec 'pnpm --filter @taskcup/shared build && pnpm --filter @taskcup/api features && cd apps/api && parallel= && serial= && flags= && for file in $(API_TESTS); do case "$$file" in -*) flags="$$flags $$file"; continue ;; esac; case " $(API_EXCLUSIVE_TESTS) " in *" $$file "*) serial="$$serial $$file" ;; *) parallel="$$parallel $$file" ;; esac; done && status=0 && if [ -n "$$parallel" ]; then $(DB_TEST) $(TEST_WORKERS) $$parallel $$flags || status=$$?; fi && if [ -n "$$serial" ]; then $(DB_TEST) 1 $$serial $$flags || status=$$?; fi && exit $$status'

.PHONY: test-isolation
test-isolation: export TEST_DB_DEFAULT_CLUSTERS = 4
test-isolation: check-dependencies .env
	$(COMPOSE) up -d --wait test-db
	$(call queue,--cpus 4) $(COMPOSE) run --rm --no-deps -e DATABASE_URL=$(TEST_DATABASE_URL) tools sh -ec 'pnpm --filter @taskcup/shared build && pnpm --filter @taskcup/api features && cd apps/api && node --import tsx --test test/database-isolation.test.ts'

test-e2e: check-dependencies .env
	$(call queue,--cpus $(E2E_WORKERS)) docker/e2e.sh $(E2E_TESTS)

.PHONY: test-project-export-browser
test-project-export-browser: check-dependencies .env
	TASKCUP_LARGE_EXPORT_TEST=1 $(call queue,--cpus 1) timeout --kill-after=30s 60m docker/e2e.sh --project=exclusive e2e/site-project-export-large.spec.ts e2e/site-project-export-transport.spec.ts

# Import memory: RSS of validation and writing for 95 and 300 MiB exports (long, one worker).
# --expose-gc lets each phase start from a collected heap, so RSS shows retained memory, not GC headroom.
test-import-memory: check-dependencies .env
	$(MAKE) test-api-scale API_TESTS="test/import-memory.api.test.ts --expose-gc" TEST_WORKERS=1 IMPORT_MEMORY_RUN=1 IMPORT_MEMORY_WRITE=1

test: test-unit
	$(MAKE) test-api
ifeq ($(origin API_TESTS),undefined)
	$(MAKE) test-api-scale
endif
	$(MAKE) test-import-memory
	$(MAKE) test-e2e

.PHONY: cluster-load cluster-load-matrix production-smoke helm-check cloud-check
cluster-load:
	CPUQ_LEND=0 $(call queue,--cpus 8) docker/production/smoke.sh k6

cluster-load-matrix:
	CPUQ_LEND=0 $(call queue,--cpus 8) bash docker/cluster-load/k6-matrix.sh "$(BASE_REF)"

production-smoke:
	$(QUEUE) docker/production/smoke.sh smoke

PACKAGE_VERSION ?= 1.1.0
PACKAGE_OUTPUT ?= $(EVIDENCE_DIR)/packages

.PHONY: package-installer package-linux test-packaging-common
package-installer:
	packaging/installer/build.sh "$(PACKAGE_VERSION)" "$(PACKAGE_OUTPUT)"

package-linux:
	$(QUEUE) packaging/linux/build.sh "$(PACKAGE_VERSION)" "$(PACKAGE_OUTPUT)"

test-packaging-common: check-dependencies
	packaging/tests/lifecycle.sh
	packaging/tests/vm-guard.test.sh
	packaging/linux/postgres-runtime.test.sh
	node --test packaging/tests/api-bind.mjs
	$(QUEUE) packaging/tests/edge.sh

helm-check:
	$(QUEUE) python3 docker/helm/verify.py

cloud-check:
	sh docker/cloud/aws/verify.sh

build: check-dependencies .env
	$(QUEUE) $(RUN) pnpm -r run build

.PHONY: outbox-status outbox-release outbox-retry outbox-retry-all
outbox-status: .env
	$(RUN) pnpm --filter @taskcup/api exec tsx src/core/outbox.ts status

outbox-release: .env
	$(COMPOSE) run --rm --no-deps -e SUBSCRIBER tools pnpm --filter @taskcup/api exec tsx src/core/outbox.ts release

outbox-retry: .env
	$(COMPOSE) run --rm --no-deps -e ID tools pnpm --filter @taskcup/api exec tsx src/core/outbox.ts retry

outbox-retry-all: .env
	$(COMPOSE) run --rm --no-deps -e SUBSCRIBER tools pnpm --filter @taskcup/api exec tsx src/core/outbox.ts retry-all

PERF_STATS ?= both
export TQL_PERF_CASES
MAIL_DIGEST_SAMPLE ?=
PERF_TESTS ?= test/*.perf.ts
PERF_WORKERS ?= 2
# Queue places for the whole perf run: four per parallel file leave room for each file's API and PostgreSQL work.
PERF_CPUS ?= 8
.PHONY: perf perf-issues perf-permissions seed-perf
perf-issues: PERF_TESTS = test/issues.perf.ts
perf-permissions: PERF_TESTS = test/permissions.perf.ts
perf perf-issues perf-permissions: export TEST_DB_DEFAULT_CLUSTERS = $(PERF_WORKERS)
perf perf-issues perf-permissions: .env
	$(if $(MAIL_PERF_TESTS),docker/mail-test-pki.sh)
	$(PERF_COMPOSE) up -d --wait test-db $(if $(MAIL_PERF_TESTS),greenmail) $(if $(AI_PERF_TESTS),ai-fixture)
	$(call queue,--cpus $(PERF_CPUS)) $(PERF_COMPOSE) run --rm --no-deps -e TEST_DATABASE_URL=$(TEST_DATABASE_URL) -e TEST_LARGE_DATASETS=1 -e TEST_DB_CLEAN_DATASETS=1 -e PERF_STATS=$(PERF_STATS) -e TQL_PERF_CASES -e MAIL_DIGEST_SAMPLE=$(MAIL_DIGEST_SAMPLE) tools sh -ec 'pnpm --filter @taskcup/shared build && pnpm --filter @taskcup/api features && cd apps/api && $(DB_TEST) $(PERF_WORKERS) $(PERF_TESTS)'

seed-perf: migrate
	$(QUEUE) $(RUN) pnpm --filter @taskcup/api exec tsx src/seed-perf.ts

.PHONY: rotate-secrets
rotate-secrets: migrate
	$(RUN) pnpm --filter @taskcup/api exec tsx src/modules/secrets/rotate.ts

.PHONY: rotate-oidc-key
rotate-oidc-key: migrate
	$(RUN) pnpm --filter @taskcup/api exec tsx src/modules/oauth/rotate-oidc-key.ts

PLUGIN_OUTPUT ?= $(EVIDENCE_DIR)/packages
export PLUGIN PLUGIN_OUTPUT PLUGIN_REMOTE_ORIGIN
.PHONY: plugin-archive test-licenses
plugin-archive:
	python3 plugins/tools/build-archive.py

test-licenses:
	python3 -B -m unittest discover -s plugins/tools -p test_build_archive.py
	node --test scripts/third-party-notices.test.mjs

export TASKCUP_CONNECTOR_ORIGIN TASKCUP_CONNECTOR_BROKER_ORIGIN TASKCUP_CONNECTOR_CLIENT_ID
.PHONY: connector-package loom-build test-plugin-packages test-loom-browser test-figma-browser test-plugin-web figma-companion
connector-package: .env
	$(QUEUE) sh docker/connector-package.sh

loom-build: .env
	$(QUEUE) $(RUN) sh plugins/loom/build.sh

test-plugin-packages: check-dependencies .env
	$(QUEUE) $(RUN) node --experimental-transform-types --test plugins/connector-tools/archives.test.ts plugins/connector-tools/contract.test.ts plugins/connector-tools/native.test.ts plugins/confluence/provider.test.ts plugins/confluence/security.test.ts plugins/figma/test/protocol.test.ts plugins/figma/test/integration.test.ts plugins/loom/test/record.test.ts

test-loom-browser: .env
	$(QUEUE) $(COMPOSE) -f compose.yaml -f docker/compose.e2e.yaml run --rm --no-deps browser node --experimental-transform-types --test plugins/loom/test/panel.browser.ts

test-figma-browser: .env
	$(QUEUE) $(COMPOSE) -f compose.yaml -f docker/compose.e2e.yaml run --rm --no-deps browser node --experimental-transform-types --test plugins/figma/test/panel.browser.ts

test-plugin-web: .env
	$(QUEUE) $(RUN) pnpm exec vitest run --maxWorkers=1 apps/web/src/modules/plugin-host/bridge.unit.test.ts apps/web/src/modules/plugins/admin.unit.test.tsx apps/web/src/modules/oauth/login-return.unit.test.ts

export FIGMA_COMPANION_ID FIGMA_COMPANION_TASKCUP_ORIGIN
figma-companion: .env
	sh docker/figma-companion.sh

CLIENT_TARGETS ?= gmail outlook vscode jetbrains
export TASKCUP_GMAIL_ORIGIN TASKCUP_GMAIL_CLIENT_ID TASKCUP_GMAIL_ICON
export TASKCUP_OUTLOOK_ORIGIN TASKCUP_OUTLOOK_CLIENT_ID TASKCUP_OUTLOOK_ADDIN_BASE
.PHONY: clients test-clients test-clients-browser test-ide-vscode test-ide-jetbrains
IDE_COMPOSE = $(COMPOSE) -f compose.yaml -f docker/compose.ide-test.yaml
clients: check-dependencies .env
	$(if $(filter-out jetbrains,$(CLIENT_TARGETS)),$(QUEUE) $(COMPOSE) run --rm --no-deps -e TASKCUP_GMAIL_ORIGIN -e TASKCUP_GMAIL_CLIENT_ID -e TASKCUP_GMAIL_ICON -e TASKCUP_OUTLOOK_ORIGIN -e TASKCUP_OUTLOOK_CLIENT_ID -e TASKCUP_OUTLOOK_ADDIN_BASE tools pnpm exec tsx clients/build.ts $(filter-out jetbrains,$(CLIENT_TARGETS)))
	$(if $(filter jetbrains,$(CLIENT_TARGETS)),$(call queue,--cpus 2) $(IDE_COMPOSE) run --rm --no-deps jetbrains)

test-ide-vscode: .env
	$(MAKE) clients CLIENT_TARGETS=vscode
	$(QUEUE) $(IDE_COMPOSE) run --rm --no-deps vscode-test

test-ide-jetbrains: .env
	$(call queue,--cpus 2) $(IDE_COMPOSE) run --rm --no-deps jetbrains test buildPlugin

test-clients: check-dependencies .env
	$(QUEUE) $(RUN) pnpm exec tsx --test clients/test/*.test.ts

test-clients-browser: check-dependencies .env
	$(QUEUE) $(COMPOSE) -f compose.yaml -f docker/compose.e2e.yaml run --rm --no-deps browser node_modules/.bin/playwright test --config=clients/playwright.config.ts
