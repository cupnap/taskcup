import type {McpClient,McpSettings} from '@taskcup/shared';
import {trustsDestination} from '../../core/mcp-registration';

// Destinations each client names when it registers or describes itself in a metadata document.
// Loopback ports are chosen at run time.
const destinations:Record<McpClient,string[]>={
  claude:['https://claude.ai/api/mcp/auth_callback'],
  chatgpt:['https://chatgpt.com/connector_platform_oauth_redirect'],
  claudeCode:['http://localhost:51990/callback','http://127.0.0.1:51990/callback','https://claude.ai'],
  codex:['http://127.0.0.1:42187/callback'],
  cursor:['cursor://anysphere.cursor-mcp/oauth/callback'],
  vscode:['https://insiders.vscode.dev/redirect','https://vscode.dev/redirect','http://127.0.0.1:33418/','https://code.visualstudio.com'],
};
function registrationOrigin(uri:string) {
  const url=new URL(uri);
  return url.protocol==='http:' ? 'http://'+url.hostname+':*' : url.protocol+'//'+url.host;
}
export function clientReadiness(settings:Pick<McpSettings,'registrationOrigins'|'allowedDomains'>) {
  return (Object.keys(destinations) as McpClient[]).map(id=>({
    id,blockedOrigins:destinations[id].filter(uri=>!trustsDestination(uri,settings)).map(registrationOrigin),
  }));
}
