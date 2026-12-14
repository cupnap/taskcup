import { tokenScopeSchema, type TokenScope } from './modules/tokens/schemas';
import { grants } from './generated/catalog';
export type ProjectRole = 'admin' | 'member' | 'viewer';
import type {AppLocale} from './modules/localization/schemas';

export type Actor = { anonymous?:true; guest?:boolean; readProjectId?:string; id: string; sysadmin: boolean; directoryActions?: Action[]; sessionId: string; language?: AppLocale; token?: {id:string; scopes:TokenScope[]; serviceAccount:boolean; oauthClientId?:string; oauthGrantId?:string; oauthScopes?:string[]; pluginKey?:string; pluginInstallationId?:string; pluginProjectIds?:string[]|null} };
export type Scope = { projectId?: string; issueId?: string };
export interface ActionRule {
  scope: 'global' | 'project';
  tokenScope?: TokenScope;
  additionalTokenScopes?: readonly TokenScope[];
  tokenOnly?: true;
  directoryToken?: true;
  // Why API tokens never receive this action; required when tokenScope is absent.
  sessionOnly?: string;
  audit?: true;
  pluginDenied?: true;
  pluginCredential?: true;
  requiredCredential?: 'oauth'|'personal'|'provision';
  projectFallback?: Action;
  authenticated?: boolean;
  authenticatedWhen?: string;
  sysadmin?: boolean;
  roles?: readonly ProjectRole[];
  configurable?: false;
  // Store new project grants outside the table enumerated by older API replicas.
  extensionRule?: true;
}
export type Action = keyof typeof grants;
export const actionRules: Readonly<Record<Action, ActionRule>> = grants;
export const actions = Object.keys(grants) as Action[];

function grantsFor(role: ProjectRole) {
  return actions.filter((action) => actionRules[action].roles?.includes(role));
}
export const projectGrants: Record<ProjectRole, readonly Action[]> = {
  admin: grantsFor('admin'),
  member: grantsFor('member'),
  viewer: grantsFor('viewer'),
};

// All token scopes include read access so mutation responses can resolve visible resources.
// An action without a scope is session-only, including newly registered actions.
const readTokenScopes = tokenScopeSchema.options.filter(scope => scope !== 'monitoring' && scope !== 'directory:provision');
export function scopesForAction(action: Action, mutation = false): readonly TokenScope[] {
  const {tokenScope: scope, directoryToken, additionalTokenScopes} = actionRules[action];
  if (!scope || actionRules[action].requiredCredential==='oauth') return [];
  const scopes: readonly TokenScope[] = scope === 'read' ? mutation ? ['write'] : readTokenScopes
    : directoryToken ? [scope, 'directory:admin'] : [scope];
  return additionalTokenScopes?.length
    ? tokenScopeSchema.options.filter(candidate => scopes.includes(candidate) || additionalTokenScopes.includes(candidate))
    : scopes;
}
export const visitorActions: readonly Action[] = [
  'project.list','query.search','dashboard.view','project.view','issue.view','issue.create','issue.comment','board.view','board.read',
];
export const visitorCanWrite = (action: Action) => action === 'issue.create' || action === 'issue.comment';
export function tokenAllows(actor: Actor, action: Action, mutation = false) {
  if (actor.guest && action === 'project.create') return false;
  if (actor.anonymous) return visitorActions.includes(action) && (!mutation || visitorCanWrite(action));
  const credential = actor.token;
  const rule = actionRules[action];
  if (rule.requiredCredential==='oauth')
    return !!credential?.oauthClientId && (action!=='oauth.webhooks' ||
      (!!credential.oauthScopes?.includes('manage:webhook') && credential.scopes.length>0));
  if (rule.requiredCredential==='provision') return !!credential?.serviceAccount && !credential.oauthClientId &&
    !credential.pluginInstallationId && credential.scopes.includes('directory:provision');
  if (rule.requiredCredential==='personal' && (!credential || credential.serviceAccount ||
      credential.oauthClientId || credential.pluginInstallationId)) return false;
  if (credential?.oauthClientId && (action.startsWith('webhook.') ||
      (credential.pluginProjectIds && rule.tokenScope === 'system:admin'))) return false;
  if (rule.pluginCredential) return !!credential?.pluginInstallationId;
  if (!credential) return !rule.tokenOnly;
  if (credential.pluginInstallationId && (rule.pluginDenied ||
      (credential.pluginProjectIds && rule.tokenScope === 'system:admin'))) return false;
  return scopesForAction(action, mutation).some(scope => credential.scopes.includes(scope) &&
    (scope !== 'directory:admin' || (!credential.pluginInstallationId && !credential.serviceAccount)));
}
