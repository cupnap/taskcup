import {isIP} from 'node:net';
import {ApiError} from '../../core';
import {destinationHost, outboundAllowlist} from '../../core/outbound-policy';

type Entry = {host: string; port?: number};
const standardPorts = new Set([80, 443]);
const refused = () => new ApiError(400, 'OUTBOUND_ADDRESS', 'Outbound destination is invalid or prohibited');

function canonicalHost(host: string) {
  const bare = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return isIP(bare) === 6 ? new URL('http://[' + bare + ']').hostname.slice(1, -1) : bare;
}

// An administrator lists `host`, `IP`, `CIDR` (standard ports 80 and 443) or `host:port`, `IP:port`, `[IPv6]:port`.
export function previewHostEntry(raw: string): Entry {
  const value = raw.trim().toLowerCase();
  const match = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/.exec(value) ?? /^([^:\/\[\]]+):(\d{1,5})$/.exec(value);
  const host = match ? match[1]! : value;
  const port = match ? Number(match[2]) : undefined;
  if (port !== undefined && (port < 1 || port > 65535)) throw refused();
  const canonical = host.includes('/') ? host : canonicalHost(host);
  outboundAllowlist([canonical]);
  return {host: canonical, port};
}

// The list entries the request depends on for its address or port.
export function previewEntriesFor(entries: readonly string[], url: URL, address: string, internal: boolean) {
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!internal && standardPorts.has(port)) return [];
  const host = canonicalHost(destinationHost(url));
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  return entries.filter(raw => {
    const entry = previewHostEntry(raw);
    if (!internal) return !standardPorts.has(port) && entry.port === port && entry.host === host;
    if (entry.port === undefined ? !standardPorts.has(port) : entry.port !== port) return false;
    const {hosts, networks} = outboundAllowlist([entry.host]);
    return hosts.has(host) || networks.check(address, family);
  });
}

// Previews use ports 80 and 443 unless the administrator listed this host with another port. Internal hosts
// are reachable only through the list, on the ports their entries allow.
export function previewAllowance(entries: readonly string[], url: URL) {
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const host = canonicalHost(destinationHost(url));
  const parsed = entries.map(previewHostEntry);
  const explicit = parsed.filter(entry => entry.port === port && entry.host === host);
  if (!standardPorts.has(port) && !explicit.length) throw refused();
  return [...parsed.filter(entry => entry.port === undefined && standardPorts.has(port)), ...explicit].map(entry => entry.host);
}
