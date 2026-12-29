import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Controller, Get, Module, Param, Req } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  actions,
  actionRules,
  directoryGlobalGrantActionSchema,
  type Action,
  type ActionRule,
  type Issue,
} from '@taskcup/shared';
import { ApplicationModule } from '../src/bootstrap';
import { Require, type ActorRequest } from '../src/core';
import { projectPermissionTable } from '../src/core/permission-rules';
import { allowViewerAssignment, issueFixture, response } from './issues-fixture';

// System-wide actions have no project parameter. Their immutable default rows are part of the matrix too.
const globalDefaults: Partial<Record<Action, ActionRule>> = {
  'ai.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'ai.use': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'ai-agents.sessions': {scope:'global',authenticated:true,tokenScope:'read',audit:true,pluginDenied:true},
  'ai-chat.review': {scope:'global',authenticated:true,tokenScope:'write',audit:true,pluginDenied:true},
  'devops.retention.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'export.manage': {scope:'global',sysadmin:true,audit:true,pluginDenied:true,tokenScope:'system:admin'},
  'export.jobs': {scope:'global',authenticated:true,pluginDenied:true,tokenScope:'read'},
  'views.personal.read': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'views.personal.write': {scope:'global',authenticated:true,tokenScope:'write',pluginDenied:true},
  'api-graph.read': {scope:'global',authenticated:true,tokenScope:'read'},
  'api-limits.inspect': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin'},
  'api-limits.manage': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin',audit:true},
  'cluster.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'cluster.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'query.jql.sanitize': {tokenScope:'system:admin',scope:'global',sysadmin:true,pluginDenied:true},
  'query.filters.write': {tokenScope:'write',scope:'global',authenticated:true,audit:true},
  'query.filters.transfer': {tokenScope:'system:admin',scope:'global',sysadmin:true,audit:true,pluginDenied:true},
  'query.filters.admin': {tokenScope:'system:admin',scope:'global',sysadmin:true,pluginDenied:true},
  'query.subscriptions.read': {tokenScope:'read',scope:'global',authenticated:true,pluginDenied:true},
  'query.subscriptions.admin': {tokenScope:'system:admin',scope:'global',sysadmin:true,pluginDenied:true,audit:true},
  'query.subscriptions.write': {tokenScope:'write',scope:'global',authenticated:true,pluginDenied:true,audit:true},
  'chat.admin': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'chat.link': {scope:'global',authenticated:true,audit:true,pluginDenied:true,sessionOnly:'Linking an external identity requires an interactive account session'},
  'mcp.connect': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'mcp.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'admin-settings.manage': {scope:'global',sysadmin:true,audit:true,pluginDenied:true,tokenScope:'system:admin'},
  'admin-settings.inspect': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin'},
  'observability.scrape': {scope:'global',authenticated:true,tokenOnly:true,tokenScope:'monitoring',pluginDenied:true},
  'observability.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'observability.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'observability.support': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'observability.export': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'screens.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true},
  'teams.view': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'teams.change': {scope:'global',authenticated:true,tokenScope:'write',audit:true,pluginDenied:true},
  'teams.admin': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'teams.hierarchy.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true},
  'directory-sync.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'directory-sync.provision': {scope:'global',authenticated:true,tokenScope:'directory:provision',audit:true,pluginDenied:true,requiredCredential:'provision'},
  'automation.admin': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'tokens.self': { pluginDenied:true, audit:true,scope:'global', authenticated:true, sessionOnly:'An API token must not issue, revoke or administer credentials'},
  'tokens.accounts': { pluginDenied:true, audit:true,scope:'global', sysadmin:true, sessionOnly:'An API token must not issue, revoke or administer credentials'},
  'tokens.admin': { pluginDenied:true, audit:true,scope:'global', sysadmin:true, sessionOnly:'An API token must not issue, revoke or administer credentials'},
  'audit.view': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true},
  'bulk.change': {scope:'global',authenticated:true,tokenScope:'write',audit:true,pluginDenied:true},
  'bulk.view': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'audit.manage': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true},
  'security-detect.view': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true},
  'security-detect.manage': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true},
  'site-export.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'site-export.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'site-export.download': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'links.previews.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'links.feeds.manage': {scope:'global',authenticated:true,pluginDenied:true,audit:true,
    sessionOnly:'Only a signed-in person can issue or revoke feed credentials'},
  'account.self': { pluginDenied:true, tokenScope:'read', scope: 'global', authenticated: true },
  'admin.users.manage': { pluginDenied:true, audit:true, tokenScope:'system:admin', scope: 'global', sysadmin: true },
  'board.read': { tokenScope: 'read', scope: 'global', authenticated: true },
  'board.configure': { audit: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:boards'], scope: 'global', authenticated: true },
  'board.order': { tokenScope: 'write', scope: 'global', authenticated: true },
  'board.configureSystem': { audit: true, tokenScope: 'system:admin', pluginDenied: true, scope: 'global', sysadmin: true },
  'sprint.configure': { audit: true, tokenScope: 'write', scope: 'global', authenticated: true },
  'customfields.global': { audit:true, tokenScope:'system:admin', scope: 'global', sysadmin: true },
  'dashboard.manage': { tokenScope:'write', scope: 'global', authenticated: true },
  'dashboard.view': { tokenScope:'read', scope: 'global', authenticated: true },
  'dashboard.system.manage': { tokenScope:'system:admin', scope:'global', sysadmin:true, audit:true, pluginDenied:true },
  'goals.home': { scope: 'global', authenticated: true, tokenScope: 'read' },
  'goals.home.write': { scope: 'global', authenticated: true, tokenScope: 'write', audit: true },
  'goals.home.follow': { scope: 'global', authenticated: true, tokenScope: 'write' },
  'goals.schedule.manage': { scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true },
  'import.system': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true},
  'integrations.overview': { scope: 'global', authenticated: true, pluginDenied: true, tokenScope: 'read' },
  'issue-config.manage': { scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true },
  'issue-config.project.assign': { scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true },
  'issue-extras.user-properties.edit': { scope: 'global', authenticated: true, tokenScope: 'write', audit: true, pluginDenied: true },
  'issue-extras.user-properties.manage': { scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true },
  'issue.attachments.manage': { scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin' },
  'mail.admin': { scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin' },
  'mail.use': { pluginDenied:true, scope: 'global', authenticated: true, tokenScope: 'read' },
  'plans.view': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'plans.change': {scope:'global',authenticated:true,tokenScope:'write',pluginDenied:true,audit:true},
  'push.view': {scope:'global',authenticated:true,pluginDenied:true,sessionOnly:'Device subscriptions require a signed-in browser session'},
  'push.manage': {scope:'global',authenticated:true,pluginDenied:true,audit:true,sessionOnly:'Device subscriptions require a signed-in browser session'},
  'push.admin': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin',audit:true},
  'mfa.admin.verify': {scope: 'global', sysadmin: true, audit: true, sessionOnly: 'Administrator verification uses an interactive session'},
  'mfa.factors.manage': { scope: 'global', authenticated: true, audit: true, tokenScope: 'read' },
  'mfa.policy.manage': { scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin' },
  'sso.manage': { scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin', pluginDenied:true },
  'oauth.self': {scope:'global',authenticated:true,sessionOnly:'A signed-in user must manage delegated access',pluginDenied:true,audit:true},
  'oauth.manage': {scope:'global',sysadmin:true,sessionOnly:'A signed-in user must manage delegated access',pluginDenied:true,audit:true},
  'oauth.register': {scope:'global',requiredCredential:'personal',authenticated:true,tokenScope:'write',pluginDenied:true,audit:true},
  'oauth.resources': {scope:'global',requiredCredential:'oauth',authenticated:true,tokenScope:'read'},
  'notification.admin': { audit:true, tokenScope:'system:admin', scope: 'global', sysadmin: true },
  'notification.use': { pluginDenied:true, tokenScope:'read', scope: 'global', authenticated: true },
  'permissions.admin': { audit:true, tokenScope:'system:admin', directoryToken: true, scope: 'global', sysadmin: true },
  'permission-levels.admin': {scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin'},
  'worklog.settings.manage': {scope: 'global', sysadmin: true, audit: true, pluginDenied: true, tokenScope: 'system:admin'},
  'worklog.settings.read': {scope: 'global', authenticated: true, tokenScope: 'read'},
  'worklog.timesheet.read': {scope: 'global', authenticated: true, tokenScope: 'read'},
  'workflow.admin': {scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin'},
  'workflow.rule.skip': {scope: 'global', sysadmin: true, sessionOnly: 'Only the server records a skipped workflow rule', audit: true},
  'permission-directory.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true, pluginDenied: true},
  'permission-directory.groups.delegate': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true, pluginDenied: true},
  'permission-directory.people.browse': {scope: 'global', sysadmin: true, tokenScope: 'read', pluginDenied: true},
  'permission-directory.shared.create': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.bulk.change': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.subscriptions.manage': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.users.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', directoryToken: true, audit: true, pluginDenied: true},
  'permission-directory.product.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', directoryToken: true, audit: true, pluginDenied: true},
  'plugins.manage': { scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true },
  'plugins.configure': { scope:'global', sysadmin:true, projectFallback:'project.members.manage', tokenScope:'system:admin', pluginDenied:true, audit:true },
  'plugins.storage.read': { scope:'global', authenticated:true, pluginCredential:true },
  'plugins.storage.write': { scope:'global', authenticated:true, pluginCredential:true, audit:true },
  'plugins.view': { scope:'global', authenticated:true, sessionOnly:'Interactive plugin modules' },
  'plugins.request.read': { scope:'global', authenticated:true, tokenScope:'read', pluginDenied:true },
  'plugins.request.create': { scope:'global', authenticated:true, tokenScope:'write', pluginDenied:true, audit:true },
  'plugins.request.review': { scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true },
  'plugins.remote.verify': { scope:'global', authenticated:true, pluginCredential:true },
  'plugins.runtime.enqueue': { scope:'global', authenticated:true, pluginCredential:true },
  'plugins.runtime.webUrl': { scope:'global', authenticated:true, pluginCredential:true, audit:true },
  'plugins.workflow.skip': { scope:'global', sysadmin:true, sessionOnly:'Only the server records a skipped unavailable app rule', audit:true },
  'policies.manage': {scope:'global',sysadmin:true,audit:true,pluginDenied:true,tokenScope:'system:admin'},
  'project.create': { audit:true, tokenScope:'system:admin',
    scope: 'global',
    sysadmin: true,
    authenticatedWhen: 'PROJECT_CREATE_FOR_ALL_USERS',
  },
  'project.list': { tokenScope:'read', scope: 'global', authenticated: true },
  'project.settings.list': { tokenScope:'system:admin', scope: 'global', sysadmin: true },
  'projects.categories.manage': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.identity.manage': {tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.star': {tokenScope:'write', scope:'global', authenticated:true},
  'projects.templates.manage': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.trash': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.trash.view': {tokenScope:'system:admin', scope:'global', sysadmin:true},
  'query.search': { tokenScope:'read', scope: 'global', authenticated: true },
  'query.plugin.read': { scope:'global', authenticated:true, pluginCredential:true },
  'query.plugin.write': { scope:'global', authenticated:true, pluginCredential:true, audit:true },
  'vcs.manage': { scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin' },
  'webhook.manage': { scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true },
};
const allUsersByDefault = new Set<Action>([
  'permission-directory.people.browse', 'permission-directory.shared.create',
  'permission-directory.bulk.change', 'permission-directory.subscriptions.manage',
]);

// Exercise the production route decorator, resolver, session authentication and guard for configurable and global actions.
function matrixRoute(action: Action) {
  const project = actionRules[action].scope === 'project';
  @Controller('decision/' + action)
  class Decision {
    @Get(project ? ':issueId' : '')
    @Require(action, project ? 'issueId' : undefined)
    read(@Req() req: ActorRequest, @Param('issueId') issueId?: string) {
      return { actor: req.actor.id, action, issueId };
    }
  }
  return Decision;
}
const matrixActions = actions.filter((action) => actionRules[action].configurable !== false);
@Module({ imports: [ApplicationModule], controllers: matrixActions.map(matrixRoute) })
class MatrixApp {}

test('catalog × role, group, user, assignee, author, outsider and inactive account through the HTTP guard', async (t) => {
  const f = await issueFixture(t, async () => {
    const app = await NestFactory.create(MatrixApp, {
      logger: ['error', 'warn'],
    });
    app.setGlobalPrefix('api');
    return app;
  });
  await allowViewerAssignment(f.db);
  const item = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {
      title: 'Проверить матрицу доступа участников',
      assigneeId: f.viewer.id,
    }),
    201,
  );
  const group = (
    await f.db.pool.query(
      "INSERT INTO permission_groups(name) VALUES ('Отдел логистики') RETURNING id",
    )
  ).rows[0].id as string;
  const grouped = await f.user('Участник отдела логистики');
  const named = await f.user('Внешний аудитор');
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)', [
    group,
    grouped.id,
  ]);
  const inactive = await f.user('Деактивированный участник');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [
    inactive.id,
  ]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  const people = [
    f.admin,
    grouped,
    named,
    f.viewer,
    f.member,
    f.outsider,
    inactive,
  ];
  for (const action of matrixActions) {
    const global = actionRules[action].scope === 'global';
    const path = '/decision/' + action + (global ? '' : '/' + item.id);
    if (global) {
      const rule = globalDefaults[action];
      assert.ok(rule, 'Missing default row for ' + action);
      assert.deepEqual(actionRules[action], rule);
      for (const user of people) {
        const allowed: boolean = !rule.pluginCredential && !rule.requiredCredential && !rule.tokenOnly && Boolean(
          rule.authenticated ||
          allUsersByDefault.has(action) ||
          (rule.sysadmin && user === f.admin) ||
          (rule.authenticatedWhen &&
            process.env[rule.authenticatedWhen] === 'true'),
        );
        const status: number = user === inactive ? 401 : allowed ? 200 : 403;
        const body: {actor:string; action:Action} = await response(
          await f.request(user, path),
          status,
        );
        if (status === 200) assert.deepEqual(body, { actor: user.id, action });
      }
      if (directoryGlobalGrantActionSchema.safeParse(action).success) {
        const grant = '/permissions/directory/global-grants/' + action;
        await response(await f.request(f.admin, grant, 'PUT', {allUsers: false, groupIds: [group]}), 200);
        for (const user of people) {
          const status = user === inactive ? 401 : user === grouped || user === f.admin ? 200 : 403;
          const body = await response(await f.request(user, path), status);
          if (status === 200) assert.deepEqual(body, {actor: user.id, action});
        }
        await response(await f.request(f.admin, grant, 'PUT', {allUsers: allUsersByDefault.has(action), groupIds: []}), 200);
      }
      continue;
    }
    for (const [token, beneficiary] of [
      ['role:admin', f.admin],
      ['group:' + group, grouped],
      ['user:' + named.id, named],
      ['assignee', f.viewer],
      ['author', f.member],
      ['authenticated', f.outsider],
    ] as const) {
      // Keep the subject issue readable independently from the action under test.
      await f.db.pool.query(
        "UPDATE permission_rules SET principals=ARRAY['authenticated'] WHERE action='issue.view'",
      );
      for (const enabled of [true, false]) {
        await f.db.pool.query(
          `UPDATE ${projectPermissionTable(action)} SET principals=$1 WHERE action=$2`,
          [enabled ? [token] : [], action],
        );
        for (const person of people) {
          const allowed =
            enabled && !actionRules[action].requiredCredential && !actionRules[action].tokenOnly &&
            (person === beneficiary || token === 'authenticated');
          const status =
            person === inactive
              ? 401
              : allowed
                ? 200
                : action === 'issue.view' || action === 'project.view'
                  ? 404
                  : 403;
          const result = await f.request(person, path);
          assert.equal(
            result.status,
            status,
            JSON.stringify({
              action,
              token,
              enabled,
              status,
              actual: result.status,
            }),
          );
          if (status === 200)
            assert.deepEqual(await result.json(), {
              actor: person.id,
              action,
              issueId: item.id,
            });
        }
      }
    }
  }
});

test('nested project routes receive the same issue scope as direct issue routes', async (t) => {
  @Controller('projects/:projectId/decision/:issueId')
  class NestedDecision {
    @Get()
    @Require('issue.edit', 'projectId')
    detail(@Param('issueId') issueId: string) {
      return { id: issueId };
    }
  }
  @Module({ imports: [ApplicationModule], controllers: [NestedDecision] })
  class NestedApp {}
  const f = await issueFixture(t, async () => {
    const app = await NestFactory.create(NestedApp, {
      logger: ['error', 'warn'],
    });
    app.setGlobalPrefix('api');
    return app;
  });
  await allowViewerAssignment(f.db);
  const { id } = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {
      title: 'Проверка вложенного маршрута',
      assigneeId: f.viewer.id,
    }),
    201,
  );
  const path = '/projects/' + f.main.id + '/decision/' + id;
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['assignee'] WHERE action='issue.edit'",
  );
  assert.deepEqual(await response(await f.request(f.viewer, path), 200), {
    id,
  });
  assert.equal((await f.request(f.member, path)).status, 403);
  const level = (
    await f.db.pool.query(
      "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",
      [f.main.id],
    )
  ).rows[0];
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2', [
    level.id,
    id,
  ]);
  assert.equal((await f.request(f.viewer, path)).status, 404);
});
