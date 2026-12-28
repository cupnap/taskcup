import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

export const mcpGroupSchema=z.enum(['read','search','write','delete','manage']);
export type McpGroup=z.infer<typeof mcpGroupSchema>;
const distinct=(values:string[])=>values.length===new Set(values).size;
const domain=z.string().trim().toLowerCase().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const loopbackRules=['http://127.0.0.1:*','http://[::1]:*','http://localhost:*'];
export function isMcpNativeClient(url:URL) {
  return ['cursor:','vscode:','vscode-insiders:'].includes(url.protocol) && !url.port && domain.safeParse(url.hostname).success;
}
export const mcpRegistrationOrigin=z.string().trim().toLowerCase().max(255).refine(value=>{
  if(loopbackRules.includes(value)) return true;
  if(!URL.canParse(value)) return false;
  const url=new URL(value);
  if(value!==url.protocol+'//'+url.host) return false;
  return isMcpNativeClient(url) || (url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))
    || (url.protocol==='https:' && domain.safeParse(url.hostname).success);
});
export function trustedRegistrationUri(raw:string,rules:string[]) {
  const url=new URL(raw);
  if(url.protocol==='http:'){
    const authority=raw.slice(raw.indexOf('://')+3).split(/[/?#]/,1)[0]!.toLowerCase();
    if(authority.replace(/:\d+$/,'')!==url.hostname) return false;
  }
  const origin=url.protocol+'//'+url.host;
  return rules.includes(origin) || (url.protocol==='http:' && rules.includes('http://'+url.hostname+':*'));
}
export const mcpSettingsSchema=z.object({
  version:taskcupNumber().int().positive(),
  groups:z.array(mcpGroupSchema).max(5).refine(distinct),
  allowApiTokens:z.boolean(),
  registrationOrigins:z.array(mcpRegistrationOrigin).max(256).refine(distinct),
  allowedDomains:z.array(domain).max(256).refine(distinct),
}).strict();
export type McpSettings=z.infer<typeof mcpSettingsSchema>;

export const mcpClientSchema=z.enum(['claude','chatgpt','claudeCode','codex','cursor','vscode']);
export type McpClient=z.infer<typeof mcpClientSchema>;
export const mcpConnectionSchema=z.object({
  serverUrl:z.string(),
  clients:z.array(z.object({id:mcpClientSchema,blockedOrigins:z.array(z.string())})),
});
export type McpConnection=z.infer<typeof mcpConnectionSchema>;
