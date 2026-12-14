import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

export function normalizeAddress(address: string) {
  if (isIP(address) !== 6 || address.includes('%')) return address;
  const canonical = new URL('http://[' + address + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  return [mapped[1]!, mapped[2]!].flatMap(word => {
    const value = parseInt(word, 16);
    return [value >>> 8, value & 255];
  }).join('.');
}

export function addressBudgetKey(address: string, prefix: number) {
  const normalized = normalizeAddress(address.split('%', 1)[0]!);
  if (isIP(normalized) !== 6) return normalized;
  const [head, tail] = normalized.split('::');
  const words = head ? head.split(':') : [];
  if (tail !== undefined) {
    const suffix = tail ? tail.split(':') : [];
    words.push(...Array<string>(8 - words.length - suffix.length).fill('0'), ...suffix);
  }
  const network = words.map((word, index) => {
    const hostBits = Math.max(0, Math.min(16, 16 * (index + 1) - prefix));
    return (parseInt(word, 16) & (0xffff << hostBits)).toString(16);
  });
  return network.join(':') + '/' + prefix;
}

let cachedProxy: {host: string; expires: number; addresses: Promise<string[]>} | undefined;
function proxyAddresses(host: string) {
  if (cachedProxy?.host !== host || cachedProxy.expires <= Date.now()) {
    const addresses = lookup(host, {all: true})
      .then(entries => entries.map(entry => normalizeAddress(entry.address)))
      .catch(() => [] as string[]);
    cachedProxy = {host, expires: Date.now() + 30_000, addresses};
  }
  return cachedProxy.addresses;
}

export async function fromTrustedProxy(request: IncomingMessage) {
  const proxy = process.env.TRUSTED_PROXY_HOST;
  const peer = normalizeAddress(request.socket.remoteAddress ?? 'unknown');
  return !!proxy && (await proxyAddresses(proxy)).includes(peer);
}

export async function clientAddress(request: IncomingMessage) {
  const peer = normalizeAddress(request.socket.remoteAddress ?? 'unknown');
  const chain = request.headers['x-forwarded-for'];
  const forwarded = typeof chain === 'string' ? chain.split(',').at(-1)?.trim() : undefined;
  if (!forwarded || forwarded.includes('%') || !isIP(forwarded)) return peer;
  return await fromTrustedProxy(request) ? normalizeAddress(forwarded) : peer;
}
