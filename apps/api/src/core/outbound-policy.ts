import type {PoolClient} from 'pg';
import { BlockList, isIP } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError } from './errors';
import { demoMode } from './demo-mode';

const addressError = () => new ApiError(400,'OUTBOUND_ADDRESS','Outbound destination is invalid or prohibited');
const configError = () => new ApiError(503,'OUTBOUND_CONFIG','Invalid outbound HTTP configuration');
function requireOutboundEnabled() {
  if (demoMode()) throw new ApiError(403,'FORBIDDEN','Permission denied');
}
const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
function validName(host: string) {
  return dnsName.test(host) && !host.split('.').some(label => label.startsWith('xn--'));
}

export function outboundUrl(input: string, base?: URL) {
  if (typeof input !== 'string' || input.length > 8192 || /[\\\s\u0000-\u001f\u007f]/u.test(input)) throw addressError();
  const authority = /^(?:https?:)?\/\/([^/?#]*)/i.exec(input)?.[1];
  if (authority === undefined && (!base || /^[a-z][a-z0-9+.-]*:/i.test(input))) throw addressError();
  let url: URL;
  try { url = new URL(input,base); } catch { throw addressError(); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port === '0') throw addressError();
  if (authority !== undefined) {
    if (!authority || /[^\x21-\x7e]|[@%]/.test(authority)) throw addressError();
    // WHATWG URL canonicalizes legacy numeric IPv4 spellings; reject them even on allowed subnets.
    const rawHost = authority.replace(/:\d*$/,'').toLowerCase();
    if (!rawHost.startsWith('[') && rawHost !== url.hostname) throw addressError();
  }
  const host = destinationHost(url);
  if (!isIP(host) && !validName(host)) throw addressError();
  return url;
}

export function destinationHost(url: URL) {
  return url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
}

function addSubnet(list: BlockList, cidr: string) {
  const parts = cidr.split('/');
  const address = parts[0]!;
  const family = isIP(address);
  const bits = family === 4 ? 32 : 128;
  const prefix = parts[1] === undefined ? bits : Number(parts[1]);
  if (!family || parts.length > 2 || (parts[1] !== undefined && !/^\d+$/.test(parts[1])) ||
      address.includes('%') || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw configError();
  list.addSubnet(address,prefix,family === 4 ? 'ipv4' : 'ipv6');
}

function subnetList(cidrs:string[]) {
  const list = new BlockList();
  for (const cidr of cidrs) addSubnet(list,cidr);
  return list;
}

const internal = subnetList(['10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','172.16.0.0/12','192.168.0.0/16','::1','fc00::/7']);
const blocked4 = subnetList([
  '0.0.0.0/8','169.254.0.0/16','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','198.18.0.0/15',
  '198.51.100.0/24','203.0.113.0/24','224.0.0.0/4','240.0.0.0/4','100.100.100.200','168.63.129.16',
]);
const blocked6 = subnetList(['::ffff:0:0/96','fd00:ec2::254','2001::/23','2001:db8::/32','2002::/16','3ffe::/16','3fff::/20']);
const global6 = subnetList(['2000::/3']);

function integerSetting(name:string, fallback:number) {
  const number = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 2147483647) throw configError();
  return number;
}

// Internal hosts and networks a destination may resolve to. Everything else must be a public address.
export function outboundAllowlist(entries: readonly string[]) {
  const hosts = new Set<string>();
  const networks = new BlockList();
  for (const entry of entries.map(value => value.trim().toLowerCase()).filter(Boolean)) {
    if (isIP(entry) || entry.includes('/')) addSubnet(networks, entry);
    else if (validName(entry)) hosts.add(entry);
    else throw configError();
  }
  return {hosts, networks};
}

export function outboundConfig(publicOnly = false) {
  return {
    ...outboundAllowlist(publicOnly ? [] : (process.env.OUTBOUND_ALLOWLIST ?? '').split(',')), connectMs:integerSetting('OUTBOUND_CONNECT_TIMEOUT_MS',3000),
    timeoutMs:integerSetting('OUTBOUND_TIMEOUT_MS',10000), maxBytes:integerSetting('OUTBOUND_MAX_RESPONSE_BYTES',1048576),
  };
}

export function isInternalAddress(address: string) {
  const family = isIP(address);
  return family !== 0 && internal.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export type DestinationResolver = (host: string) => Promise<LookupAddress[]>;

export type OutboundPolicyStore=Pick<PoolClient,'query'>;
export async function requireOutgoingDomain(db:OutboundPolicyStore,url:URL) {
  const {rows:[decision]}=await db.query<{allowed:boolean}>(
    'SELECT cardinality(outgoing_domains)=0 OR $1=ANY(outgoing_domains) AS allowed FROM policy_settings',[destinationHost(url)]);
  if (!decision?.allowed) throw addressError();
}

export async function pinnedAddress(url: URL, config: ReturnType<typeof outboundConfig>, resolve: DestinationResolver) {
  requireOutboundEnabled();
  const host = destinationHost(url);
  const literal = isIP(host);
  const answers = literal ? [{address:host, family:literal}] : await resolve(host);
  if (!answers.length) throw addressError();
  for (const {address,family} of answers) {
    if (address.includes('%') || ![4,6].includes(family) || isIP(address) !== family) throw addressError();
    const type = family === 4 ? 'ipv4' : 'ipv6';
    const local = internal.check(address,type);
    if (family === 4 ? blocked4.check(address,type) :
      blocked6.check(address,type) || (!local && !global6.check(address,type))) throw addressError();
    if (local && !config.hosts.has(host) && !config.networks.check(address,type)) throw addressError();
  }
  return answers[0]!.address;
}

// Cloud instance metadata names resolve to link-local addresses that every request is refused.
const metadataHosts = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);

const lookupAll: DestinationResolver = host => lookup(host, {all: true, verbatim: true});

// Rejects a saved destination that no request could reach. A name that does not resolve in time is left to the
// policy of each request.
export async function requireSavedDestination(url: URL, resolve = lookupAll) {
  requireOutboundEnabled();
  const host = destinationHost(url).toLowerCase();
  const config = outboundConfig();
  if (metadataHosts.has(host) || (/(?:^|\.)localhost$/.test(host) && !config.hosts.has(host))) throw addressError();
  if (isIP(host)) return void await pinnedAddress(url, config, resolve);
  const late = new AbortController();
  const answers = await Promise.race([
    resolve(host).catch(() => []),
    delay(config.connectMs, [], {signal: late.signal}).catch(() => []),
  ]);
  late.abort();
  if (answers.length) await pinnedAddress(url, config, () => Promise.resolve(answers));
}
