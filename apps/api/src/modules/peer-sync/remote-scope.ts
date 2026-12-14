import {idSchema} from '@taskcup/shared';
import type {RemoteIssue} from './remote';
import type {Config} from './sync-store';

type Scope=Pick<Config,'remoteProjects'|'creation'>;
const allowedProjects=(config:Scope)=>[...config.remoteProjects??[],...config.creation?[config.creation.project]:[]]
  .map(value=>value.toLowerCase());

export function remoteInScope(config:Pick<Config,'remoteProjects'|'creation'>,issue:Pick<RemoteIssue,'project'>) {
  const project=issue.project;
  if (!project) return false;
  const allowed=new Set(allowedProjects(config));
  return allowed.has(project.id.toLowerCase()) || (project.key!==undefined && allowed.has(project.key.toLowerCase()));
}

export function mayQueueRemoteKey(config:Scope,provider:'taskcup'|'jira-cloud'|'jira-data-center',key:string) {
  const projectKey=key.slice(0,key.lastIndexOf('-')).toLowerCase();
  // An ID-based allowlist is resolved by the worker from the issue's own project.
  return allowedProjects(config).some(project=>project===projectKey ||
    (provider==='taskcup'?idSchema.safeParse(project).success:/^\d+$/.test(project)));
}
