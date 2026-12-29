import {oauthApiScopes} from '@taskcup/shared';
import {z} from 'zod';

export const issuer=()=>new URL(process.env.APP_ORIGIN??'http://localhost:5173').origin;
export const apiResource=()=>issuer()+'/api';
export const mcpResource=()=>process.env.MCP_RESOURCE_URI || issuer()+'/mcp';

// Match the published identifier exactly, including its path. The request's Host
// and forwarding headers do not participate in either discovery or token binding.
export const resourceIndicator=z.string().max(2048).refine(value=>{
  if (value!==issuer() && value!==apiResource() && value!==mcpResource()) return false;
  if (!/^https?:\/\/[^/]/.test(value) || /[\s#\\]/u.test(value) || !URL.canParse(value)) return false;
  const url=new URL(value);
  return !url.username && !url.password;
});

// Any of these scopes lets a delegated credential reach the API.
export const oauthApiScopesSql='ARRAY['+oauthApiScopes.map(scope=>"'"+scope+"'").join(',')+']::text[]';
