import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ApiError } from './errors';
import { outboundConfig, outboundUrl, destinationHost, pinnedAddress, requireOutgoingDomain, type OutboundPolicyStore } from './outbound-policy';

// Mail protocols share the HTTP client's destination rules. Callers must dial the
// returned IP and use the original name for TLS authentication.
export async function resolveOutboundSocket(db:OutboundPolicyStore, host: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-z0-9.:\[\]-]+$/i.test(host))
    throw new ApiError(400, 'OUTBOUND_ADDRESS', 'Outbound destination is invalid or prohibited');
  const literal = host.replace(/^\[|\]$/g, '');
  const authority = isIP(literal) === 6 ? '[' + literal + ']' : host;
  const url = outboundUrl('https://' + authority + ':' + port);
  await requireOutgoingDomain(db,url);
  const config = outboundConfig();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(400, 'OUTBOUND_DNS', 'Could not resolve outbound destination')), config.connectMs);
    timer.unref();
  });
  try {
    const address = await Promise.race([
      pinnedAddress(url, config, name => lookup(name, {all: true, verbatim: true})), deadline,
    ]);
    return {address, host: destinationHost(url), port, connectMs: config.connectMs, timeoutMs: config.timeoutMs};
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'OUTBOUND_DNS', 'Could not resolve outbound destination');
  } finally {
    clearTimeout(timer);
  }
}
