// Screen-managed SQL belongs to the issue service, registered extensions and
// explicitly scoped operations. Background migrations keep their own guards.
const sqlOwners = new Map([
  ['issues', new Set([
    'seed-perf.ts',
    'modules/issues/attachment-query.ts',
    'modules/issues/create.ts',
    'modules/issues/field-writes.ts',
    'modules/issues/service.ts',
    'modules/issues/hierarchy.ts',
    'modules/issues/parent-removal.ts',
    'modules/issues/transition.ts',
    'modules/boards/issue-extension.ts',
    'modules/boards/ranks.ts',
    'modules/boards/sprints.ts',
    'modules/boards/sprint-deletion.ts',
    'modules/categories/transfer.ts',
    'modules/components/transfer.ts',
    'modules/customfields/transfer.ts',
    'modules/customfields/version-retirement.ts',
    'modules/editor/transfers.ts',
    'modules/issue-config/migration-worker.ts',
    'modules/issue-extras/backfill.ts',
    'modules/issue-extras/fields.ts',
    'modules/issue-ops/creation.ts',
    'modules/issue-ops/lifecycle.ts',
    'modules/issue-ops/move.ts',
    'modules/issue-ops/trash-retention.ts',
    'modules/issue-extras/participation.ts',
    'modules/issue-extras/service.ts',
    'modules/permission-levels/security-schemes.ts',
    'modules/plans/target-dates.ts',
    'modules/query/history-backfill.ts',
    'modules/releases/board-assignments.ts',
    'modules/releases/issue-versions.ts',
    'modules/teams/hierarchy-transfer.ts',
    'modules/teams/issue-extension.ts',
    'modules/workflow/policy.ts',
    'modules/worklog/backfill.ts',
    'modules/worklog/entries.ts',
  ])],
  ['issue_components', new Set(['modules/components/storage.ts', 'modules/components/transfer.ts', 'modules/issue-ops/move.ts'])],
  ['issue_categories', new Set(['modules/categories/issue-extension.ts', 'modules/categories/transfer.ts', 'modules/issue-ops/move.ts'])],
  ['customfield_values', new Set([
    'modules/customfields/values.ts', 'modules/customfields/transfer.ts', 'modules/customfields/version-retirement.ts',
  ])],
  ['release_issue_versions', new Set(['modules/releases/issue-versions.ts', 'modules/releases/board-assignments.ts', 'modules/issue-ops/move.ts'])],
]);

// Keep the entry points of those stores wired to their authorized callers.
// The board and dedicated security writers both use requireFieldsOnScreen.
const writerCallers = new Map([
  ['saveIssueExtensions', new Set(['modules/issues/create.ts'])],
  ['updateIssueExtensions', new Set(['modules/issues/field-writes.ts', 'modules/issues/service.ts'])],
  ['mutateBoardVersionMembers', new Set(['modules/boards/versions.ts'])],
  ['setSecurityLevel', new Set([
    'modules/issues/field-writes.ts', 'modules/issues/hierarchy.ts', 'modules/issues/service.ts', 'modules/permission-levels/index.ts', 'modules/issue-ops/lifecycle.ts',
  ])],
  ['writeStatus', new Set(['modules/issues/create.ts', 'modules/issues/service.ts', 'modules/issues/transition.ts'])],
  ['setIssueComponents', new Set(['modules/components/issue-extension.ts'])],
  ['restoreIssueComponentsFrom', new Set(['modules/site-export/project-stream-install.ts'])],
  ['restoreIssueVersionsFrom', new Set(['modules/site-export/project-stream-install.ts', 'modules/demo/seed.ts'])],
  ['restoreCustomFieldValuesFrom', new Set(['modules/site-export/project-stream-install.ts'])],
  ['moveVersionMembers', new Set(['modules/releases/transfer.ts'])],
  ['moveKanbanVersionBatch', new Set(['modules/releases/transfer.ts'])],
  ['applyTypeMigrationFields', new Set(['modules/issue-config/migration-worker.ts'])],
  ['migrateIssueStatuses', new Set([
    'modules/issue-config/migration-worker.ts', 'modules/workflow/publication.ts', 'modules/workflow/shared-worker.ts',
  ])],
]);

const table = String.raw`(?:\w+\s*\.\s*|"[^"]+"\s*\.\s*)?"?(\w+)"?`;
const mutation = new RegExp(
  String.raw`\b(insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+(?:only\s+)?${table}|\bcopy\s+${table}(?:\s*\([^)]*\))?\s+from\b`,
  'gi',
);

// First-run demo rows are fixed fixtures scoped to a newly provisioned project.
const demoFixtureInserts = new Map([
  ['issues', 'modules/demo/seed-work.ts'],
  ['issue_components', 'modules/demo/seed.ts'],
]);

const keyName = (key, computed) => key.type === 'Literal' ? key.value : !computed && key.name;

export const issueScreenWrites = {
  meta: {type: 'problem', schema: [], messages: {
    sql: 'Write {{table}} through the authorized issue service or registered issue extension.',
    writer: 'Call {{name}} through its screen-aware or maintenance entry point.',
  }},
  create(context) {
    const file = context.filename.split('/apps/api/src/').pop();
    function inspectSql(node, value) {
      if (typeof value !== 'string') return;
      for (const [, command, written, copied] of value.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ').matchAll(mutation)) {
        const table = (written ?? copied).toLowerCase();
        if (demoFixtureInserts.get(table) === file && command?.toLowerCase().startsWith('insert')) continue;
        if (sqlOwners.has(table) && !sqlOwners.get(table).has(file)) {
          context.report({node, messageId: 'sql', data: {table}});
          return;
        }
      }
    }
    function inspectWriter(node, name) {
      if (writerCallers.has(name) && !writerCallers.get(name).has(file))
        context.report({node, messageId: 'writer', data: {name}});
    }
    return {
      Literal(node) { inspectSql(node, node.value); },
      TemplateLiteral(node) { inspectSql(node, node.quasis.map(quasi => quasi.value.cooked).join(' ')); },
      ImportSpecifier(node) { inspectWriter(node, keyName(node.imported, false)); },
      MemberExpression(node) { inspectWriter(node, keyName(node.property, node.computed)); },
      Property(node) {
        if (node.parent.type === 'ObjectPattern') inspectWriter(node, keyName(node.key, node.computed));
      },
    };
  },
};
