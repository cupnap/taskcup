// Reviewed browser capabilities. The global guard also checks the actual Nest
// route template: a parameter pattern must never authorize a shadowing handler.
const publicReads = [
  'auth/setup', 'health', 'health/live', 'health/ready', 'policies/admission', 'status',
  'site/settings', 'site/language-packs', 'site/language-packs/:locale',
];
const reads = [
  'profile', 'projects', 'projects/by-key/:projectKey', 'projects/:projectId',
  'projects/:projectId/people/:userId', 'projects/:projectId/members',
  'projects/:projectId/issue-options', 'projects/:projectId/issue-mentions',
  'projects/:projectId/issues', 'projects/:projectId/workflow/issue-options',
  'projects/:projectId/editor-settings', 'projects/:projectId/custom-fields',
  'projects/:projectId/screens/create', 'projects/:projectId/approvals',
  'projects/:projectId/timeline', 'projects/:projectId/views/calendar', 'projects/:projectId/views/calendar/unscheduled',
  'projects/:projectId/components/options', 'projects/:projectId/versions', 'projects/:projectId/versions/options', 'projects/:projectId/versions/:versionId',
  'projects/:projectId/versions/:versionId/issues', 'projects/:projectId/versions/:versionId/notes',
  'projects/:projectId/versions/:versionId/approvers', 'projects/:projectId/workflow/diagram',
  'projects/:projectId/automation/examples',
  'projects/:projectId/views/summary', 'projects/:projectId/views/activity',
  'projects/:boardProjectId/boards', 'boards', 'boards/:boardId',
  'boards/:boardId/cards', 'boards/:boardId/cards/:cardId', 'boards/:boardId/cards/:cardId/detail',
  'boards/:boardId/overview', 'boards/:boardId/lanes', 'boards/:boardId/epics',
  'boards/:boardId/sprints', 'boards/:boardId/sprint-history',
  'boards/:boardId/reports', 'boards/:boardId/reports/group-issues',
  'issues/search', 'issues/:issueKey', 'issues/:issueKey/mentions', 'issues/:issueKey/transitions',
  'issues/:issueKey/screens', 'issues/:issueKey/approvals', 'issues/:issueKey/approvals/:approvalId/participants',
  'issues/:issueKey/comments', 'issues/:issueKey/comments/:requestedCommentId',
  'issues/:issueKey/comments/visibility-options', 'issues/:issueKey/activity', 'issues/:issueKey/history',
  'issues/:issueKey/watchers', 'issues/:issueKey/links', 'issues/:issueKey/links/types',
  'issues/:issueKey/parent', 'issues/:issueKey/subtasks', 'issues/:issueKey/children',
  'query/search', 'query/global', 'query/count', 'query/suggestions',
  'views/sidebar', 'views/navigation', 'views/list-grouping', 'views/recent-issues', 'views/activity', 'views/my-day', 'views/my-day/next',
  'notifications', 'notifications/unread-count',
  'worklog/settings',
  'dashboards', 'dashboards/default', 'dashboards/favorites', 'dashboards/:dashboardId',
  'dashboards/:dashboardId/data', 'dashboards/:dashboardId/widgets/:widgetId',
  'dashboards/:dashboardId/widgets/:widgetId/filters/:filterId/count',
];
const readsWithBody = ['issues/:issueKey/mentions/resolve', 'projects/:projectId/issue-mentions/resolve'];
const changes = [
  'POST projects/:projectId/issues', 'PATCH issues/:issueKey', 'POST issues/:issueKey/transitions',
  'POST issues/:issueKey/comments', 'PATCH issues/:issueKey/comments/:commentId',
  'DELETE issues/:issueKey/comments/:commentId', 'POST boards/:boardId/move', 'POST boards/:boardId/issues',
  'POST issues/:issueKey/approvals/:approvalId/decision',
];

type Capability = 'public' | 'read' | 'write';
const get = (path: string) => 'GET /api/' + path;
export const demoRoutes = new Map<string, Capability>([
  ...publicReads.map(path => [get(path), 'public'] as const),
  ...reads.map(path => [get(path), 'read'] as const),
  ...readsWithBody.map(path => ['POST /api/' + path, 'read'] as const),
  ...changes.map(path => [path.replace(' ', ' /api/'), 'write'] as const),
]);

export function demoRoute(method: string, path: unknown) {
  return typeof path === 'string' ? demoRoutes.get((method === 'HEAD' ? 'GET' : method) + ' ' + path) : undefined;
}
