export type Idp = {id:string; name:string; protocol:'oidc'|'saml'};
export type SignupMode = 'closed'|'public'|'approved';
export type Discovery = {providers:Idp[]; signup:SignupMode};
export type Mapping = {attribute:string;groupId:string};
export type Provider = Idp & {
  config:Partial<Record<'issuer'|'clientId'|'groupsAttribute'|'entityId'|'entryPoint'|'certificate'|'secondaryCertificate'|
    'spCertificate'|'emailAttribute'|'nameAttribute',string>> & {
    googleHostedDomains?:string[];
    slackTeamIds?:string[];
    slackEnterpriseIds?:string[];
    microsoftTenantIds?:string[];
    clockSkewSeconds?:number;
  };
  enabled:boolean; jit:boolean; domainOnly:boolean; secretConfigured:boolean; mappings:Mapping[];
};
export type Domain = {id:string; name:string; challenge:string; verified:boolean; verificationExpiresAt:string|null; claimed:boolean; approved:boolean; providerId:string|null};
export type Policy = {
  signup:SignupMode; restrictInvites:boolean; requireSsoGroupIds:string[]; allowedProviderIds:string[]; blockPersonalTokens:boolean;
};
