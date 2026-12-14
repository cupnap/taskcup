import { isIP } from 'node:net';
import { ApiError } from '../../core';
import { destinationHost, outboundConfig, outboundUrl } from '../../core/outbound-policy';

export function pluginServiceOrigin(raw:string) {
  const url=outboundUrl(raw);
  const host=destinationHost(url);
  const app=new URL(process.env.APP_ORIGIN??'http://localhost:5173');
  const config=outboundConfig();
  const ip=isIP(host);
  const trusted=config.hosts.has(host) || (!!ip && config.networks.check(host,ip===4?'ipv4':'ipv6'));
  if (host===destinationHost(app) || (url.protocol!=='https:' && !trusted))
    throw new ApiError(400,'PLUGIN_ORIGIN','Use a separate HTTPS plugin hostname or an explicitly trusted test destination');
  return url.origin;
}

export function validateSourceKey(key:string) {
  const raw=Buffer.from(key,'base64url');
  if (raw.length!==32 || raw.toString('base64url')!==key)
    throw new ApiError(400,'PLUGIN_RELEASE_SOURCE','Provide a valid Ed25519 public key');
}
