import {SetMetadata} from '@nestjs/common';

const tokenRoute = Symbol('Jira API token route');
export const JiraTokenRoute = () => SetMetadata(tokenRoute,true);
export function isJiraTokenRoute(handler:Function, controller:Function) {
  return Reflect.getMetadata(tokenRoute,handler) === true || Reflect.getMetadata(tokenRoute,controller) === true;
}

export const jiraTokenChallenge = 'Basic realm="Taskcup Jira API", charset="UTF-8"';

export function jiraBasicCredentials(header:string) {
  const encoded = /^Basic +([A-Za-z0-9+/]{1,2048}={0,2})$/i.exec(header)?.[1];
  if (!encoded) return;
  const bytes = Buffer.from(encoded,'base64');
  const canonical = bytes.toString('base64');
  if (encoded!==canonical && encoded!==canonical.replace(/=+$/,'')) return;
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text,'utf8'))) return;
  const match = /^([^:\s\x00-\x1f\x7f]{1,320}):(trk_[A-Za-z0-9_-]{43})$/u.exec(text);
  if (match) return {username:match[1]!,bearer:'Bearer '+match[2]};
}
