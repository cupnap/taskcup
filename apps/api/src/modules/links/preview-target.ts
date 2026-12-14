import {createHash} from 'node:crypto';
import {externalEmbed} from '@taskcup/shared';

// Query parameters that identify the page itself. Anything else (tokens, signatures, tracking) stays out of
// the anonymous request and out of the shared cache key. One-letter `t` and `p` often carry a magic link or password.
const identifying = new Set([
  'id', 'v', 'page', 'pageid', 'list', 'index', 'q', 'query', 'search', 'tab', 'lang', 'hl', 'locale', 'gid',
  'node-id', 'starting-point-node-id', 'section', 'oldid', 'diff', 'curid', 'title', 'action', 'spacekey', 'doc', 'docid',
  'article', 'post', 'topic', 'thread', 'item', 'story', 'view', 'mode', 'category', 'tag', 'version', 'rev', 'revision',
  'start', 'time', 'slide', 'name', 'movetowidget', 'showtopic', 'selectedissue', 'story_fbid',
]);
// Identifier parameters such as page_id or ELEMENT_ID are kept unless the name marks a credential.
const identifier = /^(?:[a-z]+[_-]?)?id$/i;
const credential = /sess|^sid$|token|key|secret|sig|auth|pass|code|nonce|state|credential|otp/i;
const valueLimit = 512;
// The outbound client accepts at most 8192 characters.
const urlLimit = 8192;

const kept = (name: string) => identifying.has(name.toLowerCase()) || (identifier.test(name) && !credential.test(name));

export type PreviewTarget = {key: string; url: string};

export function previewUrl(raw: string) {
  const source = new URL(raw);
  const query = [...source.searchParams]
    .filter(([name, value]) => kept(name) && value.length <= valueLimit)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  source.hash = '';
  source.search = '';
  for (const [name, value] of query) source.searchParams.append(name, value);
  return source;
}

// Only a card shows page metadata; a supported embed opens in the viewer's browser without a background request.
export function previewTarget(url: string, display: string): PreviewTarget | null {
  if (display !== 'card' && (display !== 'embed' || externalEmbed(url))) return null;
  let normalized: string;
  try {
    normalized = previewUrl(url).toString();
  } catch {
    return null;
  }
  if (normalized.length > urlLimit) return null;
  return {key: createHash('sha256').update(normalized).digest('hex'), url: normalized};
}
