import type {oauthScopes} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';

export const scopeLabels = {
  read:'oauth.read',write:'oauth.write','project:admin':'oauth.projectAdmin',
  'project:releases':'integrations.project:releases','project:components':'integrations.project:components',
  'project:boards':'integrations.project:boards','project:goals':'integrations.project:goals','project:forms':'integrations.project:forms',
  'project:reports':'integrations.project:reports','project:fields':'integrations.project:fields',
  'system:admin':'oauth.systemAdmin',
  openid:'oauth.identity',profile:'oauth.profile',email:'oauth.email',offline_access:'oauth.offline','manage:webhook':'oauth.webhook',
} as const satisfies Record<typeof oauthScopes[number],MessageKey>;
export type OAuthScope=keyof typeof scopeLabels;
export type AuthMethod='none'|'client_secret_basic'|'client_secret_post';
export type Client={
  id:string;name:string;redirectUris:string[];scopes:OAuthScope[];clientUri:string|null;metadataUrl:string|null;authMethod:AuthMethod;
  serviceAccountId:string|null;dynamicRegistration:boolean;distributed:boolean;approved:boolean;enabled:boolean;ownerId:string|null;ownerName?:string|null;secretConfigured:boolean;
  grants:number;issuedTokens:number;lastIssuedAt:string|null;
};
export type Grant={id:string;name:string;clientId:string;userName:string;resource:string;scopes:OAuthScope[];createdAt:string};
export const lines=(value:FormDataEntryValue|null)=>(typeof value==='string'?value:'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
