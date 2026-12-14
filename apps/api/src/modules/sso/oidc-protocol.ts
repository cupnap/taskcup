import * as oidc from 'openid-client';
import {z} from 'zod';
import {emailSchema, idSchema, nameSchema} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {OutboundClient} from '../../core/outbound';
import {outboundUrl} from '../../core/outbound-policy';
import {rejected, type FederationClaims, type Provider} from './federation';
import {microsoftIssuerTenant,microsoftMultiTenant,microsoftTenantTemplate,socialAccess,socialProvider,type OrganizationClaims} from './social';

const unavailable = () => new ApiError(503,'SSO_UNAVAILABLE','Identity provider is temporarily unavailable');
const providerError = () => new ApiError(400,'SSO_CONFIGURATION','Identity provider configuration is invalid');
const httpsEndpoint = z.string().max(2048).refine(value=>{
  try { const url = outboundUrl(value); return url.protocol === 'https:' && !url.hash; }
  catch { return false; }
});
const metadataSchema = z.object({
  issuer:httpsEndpoint,authorization_endpoint:httpsEndpoint,token_endpoint:httpsEndpoint,jwks_uri:httpsEndpoint,
  userinfo_endpoint:httpsEndpoint.optional(),
  authorization_response_iss_parameter_supported:z.boolean().optional(),
  token_endpoint_auth_methods_supported:z.array(z.string().max(128)).max(64).optional(),
});
export type OidcMetadata = z.output<typeof metadataSchema>;

// The protocol library delegates every discovery, token, JWKS and UserInfo connection to Taskcup.
export const oidcTransport = (client:OutboundClient):oidc.CustomFetch => async (url,{method,headers,body,signal}) => {
  if (method !== 'GET' && method !== 'POST') throw providerError();
  if (body != null && !(body instanceof URLSearchParams) && typeof body !== 'string') throw providerError();
  const requestHeaders = {...headers};
  if (body instanceof URLSearchParams) requestHeaders['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
  const result = await client.request(url,{method,headers:requestHeaders,body:body?.toString(),signal});
  if (result.status >= 500 || result.status === 429) throw unavailable();
  const contentType = result.headers['content-type'] ?? 'application/json';
  return new Response(new Uint8Array(result.body),{status:result.status,headers:{'content-type':contentType}});
};

async function guardProtocol<T>(operation:()=>Promise<T>, failure:()=>ApiError) {
  try { return await operation(); }
  catch (error) {
    const cause = error instanceof Error && error.cause instanceof ApiError ? error.cause : error;
    if (cause instanceof ApiError) {
      if (cause.getStatus() >= 500) throw unavailable();
      throw cause;
    }
    throw failure();
  }
}

export async function discover(provider:Provider,client:OutboundClient):Promise<OidcMetadata> {
  return guardProtocol(async ()=>{
    const issuer = new URL(provider.config.issuer!);
    if (issuer.protocol !== 'https:' || issuer.search || issuer.hash) throw providerError();
    const config = await oidc.discovery(issuer,provider.config.clientId!,undefined,oidc.None(),{[oidc.customFetch]:oidcTransport(client)});
    const metadata = metadataSchema.parse(config.serverMetadata());
    const trusted = microsoftMultiTenant(issuer.href) ? validMicrosoftMetadata(issuer.href,metadata) : metadata.issuer===provider.config.issuer;
    if (!trusted) throw providerError();
    await client.check(metadata.authorization_endpoint);
    return metadata;
  },providerError);
}

export function authorization(metadata:OidcMetadata,clientId:string,callback:string,nonce:string,state:string,challenge:string,fresh=false) {
  const apple = metadata.issuer === 'https://appleid.apple.com';
  const config = new oidc.Configuration(metadata,clientId);
  return oidc.buildAuthorizationUrl(config,{
    scope:apple?'openid email name':'openid email profile',redirect_uri:callback,response_type:'code',
    ...(apple?{response_mode:'form_post'}:{}),...(fresh?{prompt:'login',max_age:'0'}:{}),nonce,state,code_challenge:challenge,code_challenge_method:'S256',
  });
}

export function verifiedEmail(claims:Record<string,unknown>,issuer:string) {
  if (claims.email_verified === true || (issuer === 'https://appleid.apple.com' && claims.email_verified === 'true')) {
    const email = emailSchema.parse(claims.email);
    // Google can retain email_verified after a third-party mailbox has changed owners.
    if (issuer === 'https://accounts.google.com' && !email.endsWith('@gmail.com') && claims.hd !== email.split('@')[1])
      return undefined;
    return email;
  }
  if (microsoftIssuerTenant(issuer)) {
    const primary = claims.verified_primary_email;
    if (typeof primary === 'string' || (Array.isArray(primary) && primary.length===1))
      return emailSchema.parse(typeof primary==='string'?primary:primary[0]);
  }
  return undefined;
}

export async function exchange(provider:Provider,metadata:OidcMetadata,secret:string|null,url:URL,state:string,nonce:string,
  verifier:string,{fresh=false,request}:{fresh?:boolean;request:oidc.CustomFetch}):
  Promise<{claims:FederationClaims;authenticatedAt:number}> {
  return guardProtocol(async ()=>{
    const methods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (secret && !methods.some(method=>['client_secret_basic','client_secret_post'].includes(method))) throw providerError();
    const auth = !secret ? oidc.None() : methods.includes('client_secret_basic') ? oidc.ClientSecretBasic(secret) : oidc.ClientSecretPost(secret);
    const multiTenant = microsoftMultiTenant(provider.config.issuer!);
    if (multiTenant && !validMicrosoftMetadata(provider.config.issuer!,metadata)) throw providerError();
    // Rehydrate the pinned discovery document so openid-client enables Entra's issuer template.
    const config = multiTenant
      ? await oidc.discovery(new URL(provider.config.issuer!),provider.config.clientId!,undefined,auth,
        {[oidc.customFetch]:async()=>Response.json(metadata)})
      : new oidc.Configuration(metadata,provider.config.clientId!,undefined,auth);
    config[oidc.customFetch] = multiTenant ? microsoftTransport(provider,metadata,request) : request;
    oidc.enableNonRepudiationChecks(config);
    const result = await oidc.authorizationCodeGrant(config,url,{
      expectedState:state,expectedNonce:nonce,idTokenExpected:true,pkceCodeVerifier:verifier,
      // Allow the user the lifetime of the pending request to complete the callback.
      // The original request time is checked again before elevating the session.
      ...(fresh?{maxAge:300}:{}),
    });
    const claims = result.claims();
    if (!claims) throw rejected();
    const issuer = claims.iss;
    let email = verifiedEmail(claims,issuer);
    let attributes:Record<string,unknown> = claims;
    // A UserInfo response is usable only for the subject of the validated ID token.
    const groupClaim = provider.config.groupsAttribute;
    if (metadata.userinfo_endpoint && ((!email && claims.email_verified !== false) || (groupClaim && !(groupClaim in claims)))) {
      const info = await oidc.fetchUserInfo(config,result.access_token,claims.sub);
      if (!email && claims.email_verified !== false) email = verifiedEmail(info,issuer);
      attributes = {...claims,...info};
    }
    if (!email) throw rejected();
    const name = nameSchema.parse(attributes.name ?? email.split('@')[0]);
    const rawGroups = groupClaim ? attributes[groupClaim] : undefined;
    const groups = z.array(z.string().min(1).max(256)).max(512).parse(rawGroups ?? []);
    const organization = organizationClaims(issuer,claims);
    const subject = multiTenant ? microsoftIssuerTenant(issuer)+':'+claims.sub : claims.sub;
    return {claims:{subject,email,name,groups,...organization},authenticatedAt:(claims.auth_time ?? NaN)*1000};
  },rejected);
}

export function organizationClaims(issuer:string,claims:Record<string,unknown>):OrganizationClaims {
  const scalar = (value:unknown) => typeof value==='string' ? value : undefined;
  switch (socialProvider(issuer)) {
    case 'google': return {hostedDomain:scalar(claims.hd)};
    case 'slack': return {teamId:scalar(claims['https://slack.com/team_id']),
      enterpriseId:scalar(claims['https://slack.com/enterprise_id'])};
    case 'microsoft': return {tenantId:scalar(claims.tid)};
    default: return {};
  }
}

function validMicrosoftMetadata(configuredIssuer:string,metadata:OidcMetadata) {
  return microsoftMultiTenant(configuredIssuer) && metadata.issuer===microsoftTenantTemplate &&
    [metadata.authorization_endpoint,metadata.token_endpoint,metadata.jwks_uri]
      .every(endpoint=>new URL(endpoint).origin==='https://login.microsoftonline.com');
}

function microsoftTransport(provider:Provider,metadata:OidcMetadata,request:oidc.CustomFetch):oidc.CustomFetch {
  let expectedIssuer:string|undefined;
  return async (url,options)=>{
    const response = await request(url,options);
    if (!response.ok) return response;
    if (url===metadata.token_endpoint) {
      const token = z.object({id_token:z.string().max(65536)}).parse(await response.clone().json()).id_token;
      const segment = token.split('.')[1];
      if (!segment) throw rejected();
      const {tid,iss} = z.object({tid:idSchema,iss:z.string()}).parse(JSON.parse(Buffer.from(segment,'base64url').toString()));
      // This unverified tenant only selects the authorized key set. The protocol library verifies the token.
      if (iss!==microsoftTenantTemplate.replace('{tenantid}',tid) ||
          !socialAccess(provider.config,{tenantId:tid},false).allowed) throw rejected();
      expectedIssuer = iss;
    } else if (url===metadata.jwks_uri) {
      if (!expectedIssuer) throw rejected();
      const {keys} = z.object({keys:z.array(z.object({issuer:z.string().optional()}).passthrough()).max(256)})
        .parse(await response.json());
      return Response.json({keys:keys.filter(key=>key.issuer===expectedIssuer || key.issuer===microsoftTenantTemplate)});
    }
    return response;
  };
}
