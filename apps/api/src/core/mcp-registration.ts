import {trustedRegistrationUri,type McpSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';

type TrustPolicy=Pick<McpSettings,'registrationOrigins'|'allowedDomains'>;
export type ClientDestinations={redirect_uris:string[];client_uri:string|null};

export async function lockRegistrationPolicy(client:PoolClient) {
  const {rows:[policy]}=await client.query<TrustPolicy>(`SELECT registration_origins AS "registrationOrigins",
    allowed_domains AS "allowedDomains" FROM mcp_settings WHERE singleton FOR SHARE`);
  return policy!;
}
export function trustsDestination(uri:string,policy:TrustPolicy) {
  return trustedRegistrationUri(uri,policy.registrationOrigins)
    && (!policy.allowedDomains.length || policy.allowedDomains.includes(new URL(uri).hostname));
}
export function trustsClient(client:ClientDestinations,policy:TrustPolicy) {
  return client.redirect_uris.length>0 && client.redirect_uris.every(uri=>trustsDestination(uri,policy))
    && (client.client_uri===null || trustsDestination(client.client_uri,policy));
}
