import {grantableOauthScopes} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';
import {isProjectFunction} from '../integrations/project-functions';
import type {OAuthScope} from './model';

export const canDecline=(scope:OAuthScope)=>
  scope==='write'||scope==='system:admin'||scope==='project:admin'||isProjectFunction(scope);

export type ProjectAccess='all'|'functions'|'none';
export type ConsentChoice={kept:OAuthScope[];projects:ProjectAccess};

// The person can only narrow a request: project:admin may be replaced with the features it includes or declined.
export function consentedScopes(requested:OAuthScope[],{kept,projects}:ConsentChoice):OAuthScope[] {
  if (!requested.includes('project:admin')) return requested.filter(scope=>!canDecline(scope)||kept.includes(scope));
  const available=projects==='functions'?grantableOauthScopes(requested) as OAuthScope[]:requested;
  return available.filter(scope=>{
    if (scope==='project:admin') return projects==='all';
    if (isProjectFunction(scope)) return projects==='all'||projects==='functions'&&kept.includes(scope);
    return !canDecline(scope)||kept.includes(scope);
  });
}

export function consentProblem(requested:OAuthScope[],choice:ConsentChoice):MessageKey|undefined {
  const granted=consentedScopes(requested,choice);
  if (requested.includes('project:admin')&&choice.projects==='functions'&&!granted.some(isProjectFunction))
    return 'oauth.chooseFunction';
  const access=(scope:OAuthScope)=>scope==='read'||canDecline(scope);
  if (requested.some(access)&&!granted.some(access)) return 'oauth.chooseScope';
}
