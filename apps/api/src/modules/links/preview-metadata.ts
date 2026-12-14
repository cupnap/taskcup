import {Parser} from 'htmlparser2';
import {externalEmbed, type ExternalLinkPreview} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {OutboundClient, OutboundResponse} from '../../core/outbound';
import {previewUrl} from './preview-target';

export type PreviewResult = {preview: ExternalLinkPreview; ttlMs: number};
type PageRequest = {kind: 'page'; url: string; redirects: number; sendAccept: boolean};
type DiscoveredRequest = {kind: 'discovered'; url: string; preview: ExternalLinkPreview; expiresAt: number};
export type PreviewProgress = {next?: PageRequest | DiscoveredRequest};
const cacheMs = 15 * 60 * 1000;
// A page that asks to be revalidated on every use (no-cache, max-age=0) is fetched again at most this often.
const revalidateMs = 5 * 60 * 1000;
const expiredDiscoveryMs = 60 * 1000;
const providerEndpoints = new Map([
  ['figma', 'https://api.figma.com/v1/oembed'],
  ['loom', 'https://www.loom.com/v1/oembed'],
  ['miro', 'https://miro.com/api/v1/oembed'],
]);

function text(value: unknown, limit: number) {
  if (typeof value !== 'string') return null;
  // Lone surrogates cannot be stored in jsonb.
  const clean = value.replace(/\p{Cs}/gu, '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  // Do not cut a UTF-16 pair at the storage limit.
  return clean.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') || null;
}

function preview(title: unknown, description: unknown, siteName: unknown): ExternalLinkPreview {
  return {title: text(title, 255), description: text(description, 600), siteName: text(siteName, 100)};
}

// The request carries no credentials, so private and Vary: Cookie answers are the same for everyone.
// Only no-store keeps the metadata out of the shared cache.
function cacheLifetime({headers}: OutboundResponse) {
  const directives = (headers['cache-control'] ?? '').toLowerCase().split(',').map(value => value.trim());
  if (directives.some(value => /^no-store(?:=|$)/.test(value))) return 0;
  const lifetime = directives.flatMap(value => {
    const match = /^(?:s-maxage|max-age)\s*=\s*"?(\d{1,10})"?$/.exec(value);
    return match ? [Number(match[1]) * 1000] : [];
  });
  const revalidate = directives.some(value => /^no-cache(?:=|$)/.test(value)) || lifetime.some(value => value === 0);
  const fresh = revalidate ? revalidateMs : Math.min(cacheMs, ...lifetime);
  const age = Math.floor(Number(headers.age ?? 0) * 1000);
  return Math.max(0, fresh - (Number.isFinite(age) && age > 0 && !revalidate ? age : 0));
}

function charset(response: OutboundResponse) {
  const declared = /;\s*charset\s*=\s*"?([\w.:-]{1,40})/i.exec(response.headers['content-type'] ?? '')?.[1] ??
    /<meta[^>]{0,200}?charset\s*=\s*["']?([\w.:-]{1,40})/i.exec(response.body.subarray(0, 2048).toString('latin1'))?.[1];
  try {
    return new TextDecoder(declared ?? 'utf-8');
  } catch {
    return new TextDecoder('utf-8');
  }
}

function parseHead(html: string) {
  const openGraph = new Map<string, string>();
  let insideTitle = false;
  let inHead = true;
  let title = '';
  let description: string | undefined;
  let alternate: string | undefined;
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (tag === 'body') inHead = false;
      if (!inHead) return;
      if (tag === 'title') insideTitle = true;
      if (tag === 'meta' && attrs.content) {
        const property = attrs.property?.toLowerCase() ?? '';
        if (['og:title', 'og:description', 'og:site_name'].includes(property) && !openGraph.has(property))
          openGraph.set(property, attrs.content);
        if (!description && attrs.name?.toLowerCase() === 'description') description = attrs.content;
      }
      if (tag === 'link' && attrs.rel?.toLowerCase().split(/\s+/).includes('alternate') &&
          attrs.type?.toLowerCase() === 'application/json+oembed' && !alternate) alternate = attrs.href;
    },
    ontext(value) {
      if (inHead && insideTitle && title.length < 255) title += value.slice(0, 256);
    },
    onclosetag(tag) {
      if (tag === 'head') inHead = false;
      if (tag === 'title') insideTitle = false;
    },
  }, {decodeEntities: true});
  parser.end(html);
  return {preview: preview(openGraph.get('og:title') ?? title, openGraph.get('og:description') ?? description,
    openGraph.get('og:site_name')), alternate};
}

function discoveredEndpoint(source: URL, alternate: string | undefined) {
  if (!alternate || alternate.length > 2048) return null;
  try {
    const url = new URL(alternate, source);
    if (url.origin === source.origin && !url.username && !url.password) {
      url.hash = '';
      return url;
    }
  } catch {
    return null;
  }
  return null;
}

function providerEndpoint(source: URL) {
  const embed = externalEmbed(source.toString());
  const endpoint = embed && providerEndpoints.get(embed.provider);
  if (!endpoint) return null;
  const url = new URL(endpoint);
  url.searchParams.set('url', source.toString());
  return url;
}

function requireSuccessful(response: OutboundResponse) {
  if (response.status === 429 || response.status >= 500)
    throw new ApiError(502, 'LINKS_PREVIEW_UPSTREAM', 'External preview is temporarily unavailable');
  return response.status >= 200 && response.status < 300;
}

async function oembed(outbound: Pick<OutboundClient, 'request'>, url: URL, signal: AbortSignal) {
  const response = await outbound.request(url.toString(), {
    headers: {accept: 'application/json, application/json+oembed'}, captureBytes: 32_768, signal,
  });
  if (!requireSuccessful(response) || !/^application\/(?:json|json\+oembed)(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) return null;
  const ttlMs = cacheLifetime(response);
  if (ttlMs <= 0) return null;
  let data: unknown;
  try {
    data = JSON.parse(response.body.toString('utf8')) as unknown;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const item = data as Record<string, unknown>;
  const suggested = typeof item.cache_age === 'number' && Number.isSafeInteger(item.cache_age) && item.cache_age >= 0
    ? Math.floor(item.cache_age * 1000) : cacheMs;
  return {preview: preview(item.title, item.description, item.provider_name), ttlMs: Math.min(ttlMs, suggested)};
}

async function optionalOembed(outbound: Pick<OutboundClient, 'request'>, endpoint: URL | null, signal: AbortSignal) {
  if (!endpoint) return null;
  try {
    return await oembed(outbound, endpoint, signal);
  } catch (error) {
    signal.throwIfAborted();
    // Let the queue persist the current request when the budget is exhausted.
    if (error instanceof ApiError && error.getStatus() === 429) throw error;
    return null;
  }
}

function hasMetadata(result: PreviewResult) {
  return Boolean(result.preview.title || result.preview.description || result.preview.siteName);
}

async function discoveredPreview(outbound: Pick<OutboundClient, 'request'>, request: DiscoveredRequest, signal: AbortSignal) {
  const rich = await optionalOembed(outbound, new URL(request.url), signal);
  const ttlMs = request.expiresAt - Date.now();
  const {preview: head} = request;
  const usableRich = rich && rich.ttlMs > 0 && hasMetadata(rich);
  if (ttlMs <= 0 && usableRich) return rich;
  // Keep the title and other page metadata briefly if freshness ran out while
  // waiting for an unavailable oEmbed. Pages marked no-store are never staged.
  const headTtl = ttlMs > 0 ? ttlMs : expiredDiscoveryMs;
  const result = usableRich ? {
    preview: {
      title: rich.preview.title ?? head.title,
      description: rich.preview.description ?? head.description,
      siteName: rich.preview.siteName ?? head.siteName,
    },
    ttlMs: Math.min(headTtl, rich.ttlMs),
  } : {preview: head, ttlMs: headTtl};
  return hasMetadata(result) ? result : null;
}

export async function externalPreview(outbound: Pick<OutboundClient, 'request'>, raw: string, signal: AbortSignal,
  progress: PreviewProgress): Promise<PreviewResult | null> {
  if (progress.next?.kind === 'discovered') return discoveredPreview(outbound, progress.next, signal);
  const initial = previewUrl(raw);
  if (!progress.next) {
    const fixed = await optionalOembed(outbound, providerEndpoint(initial), signal);
    if (fixed && fixed.ttlMs > 0 && (fixed.preview.title || fixed.preview.description)) return fixed;
  }
  let pageRequest: PageRequest = progress.next ?? {kind: 'page', url: initial.href, redirects: 2, sendAccept: true};
  progress.next = pageRequest;
  const response = await outbound.request(pageRequest.url, {
    headers: pageRequest.sendAccept ? {accept: 'text/html, application/xhtml+xml'} : undefined,
    captureBytes: 131_072, maxRedirects: pageRequest.redirects, signal,
    onRedirect: ({fromOrigin, to, remaining}) => {
      pageRequest = {kind: 'page', url: to, redirects: remaining, sendAccept: pageRequest.sendAccept && fromOrigin === new URL(to).origin};
      progress.next = pageRequest;
    },
  });
  if (!requireSuccessful(response) || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) return null;
  const ttlMs = cacheLifetime(response);
  if (ttlMs <= 0) return null;
  const head = parseHead(charset(response).decode(response.body));
  const endpoint = discoveredEndpoint(new URL(pageRequest.url), head.alternate);
  if (endpoint) {
    progress.next = {kind: 'discovered', url: endpoint.href, preview: head.preview, expiresAt: Date.now() + ttlMs};
    return discoveredPreview(outbound, progress.next, signal);
  }
  const result = {preview: head.preview, ttlMs};
  return hasMetadata(result) ? result : null;
}
