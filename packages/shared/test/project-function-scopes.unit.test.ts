import {describe, expect, it} from 'vitest';
import {
  actions, grantableOauthScopes, oauthApiScopes, oauthScopes, projectFunctionScopes, scopesForAction, tokenAllows,
  type Action, type Actor, type TokenScope,
} from '../src';

const functionActions: Record<typeof projectFunctionScopes[number], Action[]> = {
  'project:releases': ['releases.manage'],
  'project:components': ['components.manage'],
  'project:boards': ['board.configure', 'board.manage'],
  'project:goals': ['goals.edit', 'goals.manage'],
  'project:forms': ['forms.manage'],
  'project:reports': ['report.manage', 'timeline.manage'],
  'project:fields': ['customfields.manage', 'issue-config.project.manage', 'screens.configure'],
};
// A new project administration action must be added here or receive a feature scope.
const administratorOnly: Action[] = [
  'ai-agents.manage', 'automation.manage', 'categories.manage', 'chat.manage', 'crm.manage', 'editor.manage', 'incidents.manage',
  'issue-extras.project-properties.edit', 'issue-ops.templates.manage', 'links.pages.manage', 'mail.manage', 'notification.manage',
  'peer-sync.manage', 'permissions.manage', 'permissions.security', 'project.members.manage', 'project.restore', 'project.update',
  'projects.migration', 'projects.trash.team', 'site-export.project.manage', 'site-export.project.view', 'webhook.project.manage',
  'workflow.manage',
];
const actor = (...scopes: TokenScope[]): Actor => ({
  id: '5f3c1c0e-6c2b-4b57-9a35-0d0f3c1f7a11', sysadmin: false, sessionId: '',
  token: {id: '0f0b2b42-5b1a-4f0c-8a52-6d0c4b6f9d22', scopes, serviceAccount: false},
});
const allowed = (scope: TokenScope, mutation: boolean) => actions.filter(action => tokenAllows(actor(scope), action, mutation));

describe('project feature scopes', () => {
  it.each(projectFunctionScopes)('%s changes only its own feature and reads what a read token reads', scope => {
    const changes = allowed(scope, true);
    // Actions with the read scope require write for a mutation, so no other mutation is available.
    expect([...changes].sort()).toEqual(functionActions[scope]);
    const administrator = allowed('project:admin', true);
    expect(changes.filter(action => !administrator.includes(action))).toEqual([]);
    expect(allowed(scope, false).filter(action => !functionActions[scope].includes(action)))
      .toEqual(allowed('read', false));
  });

  it('assigns every project administration action to one feature or keeps it with project:admin', () => {
    const administration = actions.filter(action => scopesForAction(action, true).includes('project:admin'));
    const narrow = (action: Action) => scopesForAction(action, true)
      .filter(scope => (projectFunctionScopes as readonly string[]).includes(scope));
    expect(administration.filter(action => !narrow(action).length).sort()).toEqual(administratorOnly);
    expect(administration.filter(action => narrow(action).length > 1)).toEqual([]);
    expect(actions.filter(action => narrow(action).length && !administration.includes(action))).toEqual([]);
  });

  it('extends only a client that may administer projects', () => {
    expect(grantableOauthScopes(['read', 'write', 'system:admin'])).toEqual(['read', 'write', 'system:admin']);
    expect(grantableOauthScopes(['read', 'project:admin', 'project:releases']).sort())
      .toEqual(['read', 'project:admin', ...projectFunctionScopes].sort());
  });

  it('lists as OAuth API scopes exactly the delegated scopes that reach the API', () => {
    expect(oauthScopes.filter(scope => scope === 'read' || allowed(scope as TokenScope, false).length)).toEqual([...oauthApiScopes]);
  });
});
