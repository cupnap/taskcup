import {tokenScopeSchema} from '../tokens/schemas';

export const oauthScopes=[...tokenScopeSchema.exclude(['directory:admin','monitoring','directory:provision']).options,'openid','email','profile','offline_access','manage:webhook'] as const;
export const oauthScopeDescriptions:Record<typeof oauthScopes[number],string>={
  read:'Read Taskcup resources visible to the account',
  write:'Read and change Taskcup resources within the account permissions',
  'project:admin':'Administer projects within the account permissions',
  'system:admin':'Administer Taskcup within the user permissions',
  openid:'Authenticate the user and receive a subject identifier',
  email:'Read the email address and its verification status',
  profile:'Read the user display name',
  offline_access:'Continue delegated access using a rotating refresh token',
  'manage:webhook':'Register and maintain application-owned project webhooks',
};
