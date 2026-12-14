import type {Provider} from './federation';

export const microsoftTenantTemplate = 'https://login.microsoftonline.com/{tenantid}/v2.0';
const microsoftIssuer = /^https:\/\/login\.microsoftonline\.com\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/v2\.0$/i;

export function microsoftMultiTenant(issuer:string) {
  return /^https:\/\/login\.microsoftonline\.com\/(common|organizations)\/v2\.0$/.test(issuer);
}

export function microsoftIssuerTenant(issuer:string) {
  return microsoftIssuer.exec(issuer)?.[1]?.toLowerCase();
}

export function socialProvider(issuer:string|undefined) {
  if (issuer==='https://accounts.google.com') return 'google';
  if (issuer==='https://slack.com') return 'slack';
  if (issuer==='https://appleid.apple.com') return 'apple';
  if (issuer && (microsoftIssuer.test(issuer) || microsoftMultiTenant(issuer))) return 'microsoft';
  return undefined;
}

export const organizationFilters = [
  ['googleHostedDomains','google'],['slackTeamIds','slack'],['slackEnterpriseIds','slack'],['microsoftTenantIds','microsoft'],
] as const;

export type OrganizationClaims = {hostedDomain?:string;teamId?:string;enterpriseId?:string;tenantId?:string};

function list(value:unknown):string[] {
  return Array.isArray(value) ? value.filter((item):item is string=>typeof item==='string') : [];
}

export function socialAccess(config:Provider['config'],claims:OrganizationClaims,managed:boolean) {
  const kind = socialProvider(config.issuer);
  if (kind==='apple') return {social:true,allowed:true,provision:managed};
  let rules:{ids:string[];claim?:string}[];
  switch (kind) {
    case 'google':
      rules = [{ids:list(config.googleHostedDomains),claim:claims.hostedDomain?.toLowerCase()}];
      break;
    case 'slack':
      rules = [{ids:list(config.slackTeamIds),claim:claims.teamId},{ids:list(config.slackEnterpriseIds),claim:claims.enterpriseId}];
      break;
    case 'microsoft': {
      const tenant = claims.tenantId?.toLowerCase();
      const issuerTenant = microsoftIssuerTenant(config.issuer!);
      if (!tenant || (issuerTenant && tenant!==issuerTenant)) return {social:true,allowed:false,provision:false};
      rules = [{ids:list(config.microsoftTenantIds).map(id=>id.toLowerCase()),claim:tenant}];
      break;
    }
    default: return {social:false,allowed:true,provision:true};
  }
  const configured = rules.filter(rule=>rule.ids.length);
  return {social:true,allowed:configured.every(rule=>rule.claim && rule.ids.includes(rule.claim)),provision:configured.length>0};
}
