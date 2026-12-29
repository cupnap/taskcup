import {projectFunctionScopes,tokenScopeSchema} from '../tokens/schemas';

// Token scopes that a delegated credential can hold. The remaining OAuth scopes open no project API.
export const oauthApiScopes=tokenScopeSchema.exclude(['directory:admin','monitoring','directory:provision']).options;
export const oauthScopes=[...oauthApiScopes,'openid','email','profile','offline_access','manage:webhook'] as const;
export const oauthScopeDescriptions:Record<typeof oauthScopes[number],string>={
  read:'Read Taskcup resources visible to the account',
  write:'Read and change Taskcup resources within the account permissions',
  'project:admin':'Administer projects within the account permissions',
  'project:releases':'Manage project versions within the account permissions',
  'project:components':'Manage project components within the account permissions',
  'project:boards':'Manage project boards within the account permissions',
  'project:goals':'Manage project goals within the account permissions',
  'project:forms':'Manage project forms within the account permissions',
  'project:reports':'Manage project reports and the timeline within the account permissions',
  'project:fields':'Manage project fields and screens within the account permissions',
  'system:admin':'Administer Taskcup within the user permissions',
  openid:'Authenticate the user and receive a subject identifier',
  email:'Read the email address and its verification status',
  profile:'Read the user display name',
  offline_access:'Continue delegated access using a rotating refresh token',
  'manage:webhook':'Register and maintain application-owned project webhooks',
};

// A client allowed to administer projects can also hold any narrower project feature scope.
export function grantableOauthScopes(scopes:readonly string[]):string[] {
  return scopes.includes('project:admin')?[...new Set([...scopes,...projectFunctionScopes])]:[...scopes];
}
