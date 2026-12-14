const sources = ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'];
const tests = ['**/*.test.*', '**/test/**'];
const translations = ['apps/web/src/i18n/packs/**', 'apps/api/src/core/api-message-locales/**'];
const fileLines = 500;
const functionLines = 150;
const fileRule = max => ['error', {max}];
const functionRule = max => ['error', {max, skipBlankLines:true, skipComments:true}];

export const sizeBaseline = {
  'apps/api/src/core/access.ts': {lines:1494},
  'apps/api/src/modules/automation/triggers.ts': {fn:185, lines:534},
  'apps/api/src/modules/boards/config.ts': {lines:550},
  'apps/api/src/modules/boards/read.ts': {lines:905},
  'apps/api/src/modules/boards/sprints.ts': {lines:658},
  'apps/api/src/modules/customfields/definitions.ts': {lines:530},
  'apps/api/src/modules/customfields/query.ts': {lines:626},
  'apps/api/src/modules/export/formats.ts': {fn:152},
  'apps/api/src/modules/issue-extras/properties.ts': {lines:505},
  'apps/api/src/modules/issues/activity.ts': {lines:992},
  'apps/api/src/modules/issues/attachments.ts': {lines:577},
  'apps/api/src/modules/issues/service.ts': {lines:725},
  'apps/api/src/modules/mail/worker.ts': {lines:516},
  'apps/api/src/modules/mcp/entity-tools.ts': {fn:197},
  'apps/api/src/modules/query/compiler.ts': {fn:923, lines:1012},
  'apps/api/src/modules/query/search.ts': {lines:979},
  'apps/api/src/modules/realtime/index.ts': {lines:550},
  'apps/api/src/modules/report/scope-reports.ts': {lines:503},
  'apps/api/src/modules/webhooks/journal-access.ts': {fn:153},
  'apps/api/src/modules/webhooks/payload.ts': {fn:211, lines:815},
  'apps/web/src/modules/boards/Backlog.tsx': {fn:410},
  'apps/web/src/modules/boards/BoardSettings.tsx': {fn:241},
  'apps/web/src/modules/boards/BoardView.tsx': {fn:524, lines:896},
  'apps/web/src/modules/boards/feature.tsx': {fn:170},
  'apps/web/src/modules/dashboard/Dashboards.tsx': {fn:200},
  'apps/web/src/modules/forms/TemplateEditor.tsx': {fn:157},
  'apps/web/src/modules/identity/Users.tsx': {fn:289},
  'apps/web/src/modules/issues/Activity.tsx': {lines:522},
  'apps/web/src/modules/issues/Attachments.tsx': {fn:160},
  'apps/web/src/modules/issues/Card.tsx': {fn:206},
  'apps/web/src/modules/issues/Fields.tsx': {fn:191, lines:680},
  'apps/web/src/modules/issues/List.tsx': {fn:382, lines:610},
  'apps/web/src/modules/issues/MentionEditor.tsx': {fn:173},
  'apps/web/src/modules/issues/Toolbar.tsx': {fn:255, lines:522},
  'apps/web/src/modules/mfa/Login.tsx': {fn:178},
  'apps/web/src/modules/projects/Detail.tsx': {fn:175, lines:655},
  'apps/web/src/modules/query/QueryEditor.tsx': {fn:202},
  'apps/web/src/modules/query/Search.tsx': {fn:334},
  'apps/web/src/modules/releases/ReleaseList.tsx': {fn:200},
  'apps/web/src/modules/report/Chart.tsx': {fn:153},
  'apps/web/src/modules/report/Reports.tsx': {fn:305},
  'apps/web/src/modules/screens/EditIssue.tsx': {fn:231},
  'apps/web/src/modules/timeline/TimelinePage.tsx': {fn:182},
  'apps/web/src/modules/views/Calendar.tsx': {fn:224},
  'apps/web/src/modules/workflow/editor.tsx': {fn:454, lines:576},
  'apps/web/src/modules/workflow/forms.tsx': {fn:181},
  'apps/web/src/modules/workspace/Shell.tsx': {fn:153},
  'apps/web/src/ui/editor/RichEditor.tsx': {fn:159},
};

export const sizeLimits = [
  {files:sources, ignores:[...tests, ...translations], rules:{'max-lines':fileRule(fileLines), 'max-lines-per-function':functionRule(functionLines)}},
  ...Object.entries(sizeBaseline).map(([file, {lines, fn}]) => ({
    files:[file],
    rules:{
      ...(lines ? {'max-lines':fileRule(lines)} : {}),
      ...(fn ? {'max-lines-per-function':functionRule(fn)} : {}),
    },
  })),
];
