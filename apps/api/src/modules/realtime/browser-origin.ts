import type {IncomingMessage} from 'node:http';

export function isBrowserOrigin(request: IncomingMessage) {
  const expected = process.env.APP_ORIGIN ?? 'http://localhost:5173';
  const { origin, referer } = request.headers;
  if (origin !== undefined) return origin === expected;
  if (request.method !== 'GET') return false;
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin';
  // HTTP development origins can omit Fetch Metadata on the first polling GET.
  if (!referer) return false;
  try {
    return new URL(referer).origin === expected;
  } catch {
    return false;
  }
}
