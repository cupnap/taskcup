import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

export const externalLinkPreviewSchema = z.object({
  title: z.string().max(255).nullable(),
  description: z.string().max(600).nullable(),
  siteName: z.string().max(100).nullable(),
}).strict();

export type ExternalLinkPreview = z.infer<typeof externalLinkPreviewSchema>;
type Embed = {provider: 'figma' | 'loom' | 'miro' | 'lucid' | 'drawio' | 'google'; url: string};

export const externalEmbedFrameSources = [
  'https://embed.figma.com/design/',
  'https://embed.figma.com/proto/',
  'https://embed.figma.com/board/',
  'https://embed.figma.com/slides/',
  'https://embed.figma.com/deck/',
  'https://www.loom.com/embed/',
  'https://miro.com/app/live-embed/',
  'https://lucidchart.com/documents/embeddedchart/',
  'https://www.lucidchart.com/documents/embeddedchart/',
  'https://lucid.app/documents/embeddedchart/',
  'https://viewer.diagrams.net/',
  'https://docs.google.com/document/d/',
  'https://docs.google.com/spreadsheets/d/',
  'https://docs.google.com/presentation/d/',
] as const;

function figma(url: URL): URL | null {
  const parts = /^\/(design|file|proto|board|slides|deck)\/([A-Za-z0-9]{8,128})(?:\/|$)/.exec(url.pathname);
  if (!parts) return null;
  const [, type, id] = parts;
  const embed = new URL('https://embed.figma.com/' + (type === 'file' ? 'design' : type) + '/' + id);
  embed.searchParams.set('embed-host', 'taskcup');
  for (const name of ['node-id', 'starting-point-node-id']) {
    const value = url.searchParams.get(name);
    if (value && /^\d{1,16}[-:]\d{1,16}$/.test(value)) embed.searchParams.set(name, value);
  }
  return embed;
}

function loom(url: URL): URL | null {
  const match = /^\/(?:share|embed)\/([a-f\d]{32})\/?$/i.exec(url.pathname);
  if (!match) return null;
  const embed = new URL('https://www.loom.com/embed/' + match[1]);
  const start = url.searchParams.get('t');
  if (start && /^\d{1,7}$/.test(start)) embed.searchParams.set('t', start);
  return embed;
}

function miro(url: URL): URL | null {
  const match = /^\/app\/(?:board|live-embed)\/([\w-]{8,128}(?:=|%3D)?)\/?$/i.exec(url.pathname);
  if (!match) return null;
  const embed = new URL('https://miro.com/app/live-embed/' + decodeURIComponent(match[1]!) + '/');
  const widget = url.searchParams.get('moveToWidget');
  if (widget && /^[\d-]{1,32}$/.test(widget)) embed.searchParams.set('moveToWidget', widget);
  return embed;
}

function lucid(url: URL): URL | null {
  // Lucid's public Embed Code is distinct from the ordinary share/edit URL.
  if (!/^\/documents\/embeddedchart\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\/?$/i.test(url.pathname)) return null;
  return new URL(url.pathname, url.origin);
}

function drawio(url: URL): URL | null {
  // R encodes diagram data, G identifies a Drive file. U delegates an arbitrary URL to the browser.
  if (url.pathname !== '/' || !/^#(?:R[A-Za-z0-9+/=_-]+|G[\w-]{12,256})$/.test(url.hash)) return null;
  return new URL('https://viewer.diagrams.net/' + url.hash);
}

function google(url: URL): URL | null {
  const match = /^\/(document|spreadsheets|presentation)\/d\/(e\/)?([\w-]{12,256})(?:\/(edit|view|preview|embed|pub|pubhtml|present))?\/?$/.exec(url.pathname);
  if (!match) return null;
  const [, type, published, id] = match;
  const mode = type === 'presentation' ? 'embed' : published ? type === 'spreadsheets' ? 'pubhtml' : 'pub' : 'preview';
  const embed = new URL('https://docs.google.com/' + type + '/d/' + (published ?? '') + id + '/' + mode);
  if (type === 'document' && published) embed.searchParams.set('embedded', 'true');
  if (type === 'spreadsheets') {
    const gid = url.searchParams.get('gid') ?? new URLSearchParams(url.hash.slice(1)).get('gid');
    if (gid && /^\d{1,12}$/.test(gid)) embed.searchParams.set('gid', gid);
  }
  return embed;
}

const providers: ReadonlyArray<{
  hosts: readonly string[]; provider: Embed['provider']; toEmbed: (url: URL) => URL | null;
}> = [
  {hosts: ['figma.com', 'www.figma.com', 'embed.figma.com'], provider: 'figma', toEmbed: figma},
  {hosts: ['loom.com', 'www.loom.com'], provider: 'loom', toEmbed: loom},
  {hosts: ['miro.com', 'www.miro.com'], provider: 'miro', toEmbed: miro},
  {hosts: ['lucidchart.com', 'www.lucidchart.com', 'lucid.app'], provider: 'lucid', toEmbed: lucid},
  {hosts: ['viewer.diagrams.net', 'app.diagrams.net', 'embed.diagrams.net'], provider: 'drawio', toEmbed: drawio},
  {hosts: ['docs.google.com'], provider: 'google', toEmbed: google},
];

export function externalEmbed(value: string): Embed | null {
  if (value.length > 2048 || !/^https:\/\//i.test(value) || /[\\\p{Cc}]/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  const provider = providers.find(entry => entry.hosts.includes(url.hostname));
  if (!provider) return null;
  const embed = provider.toEmbed(url);
  return embed ? {provider: provider.provider, url: embed.toString()} : null;
}

const previewSettingsFields = {
  internalHosts: z.array(z.string().trim().min(1).max(255).regex(/^[\x21-\x7e]+$/)).max(100),
  fetchesPerMinute: taskcupNumber().int().min(1).max(100000).nullable(),
};
export const linkPreviewSettingsSchema = z.object({...previewSettingsFields, version: taskcupNumber().int().positive()}).strict();
export const linkPreviewSettingsUpdateSchema = z.object({
  ...previewSettingsFields, version: taskcupNumber().int().min(1).max(2147483647),
}).strict();
export type LinkPreviewSettings = z.infer<typeof linkPreviewSettingsSchema>;
export type LinkPreviewSettingsUpdate = z.infer<typeof linkPreviewSettingsUpdateSchema>;
