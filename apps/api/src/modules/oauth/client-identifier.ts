import {idSchema,taskcupUnion} from '@taskcup/shared';
import {z} from 'zod';

// Compare the identifier as a plain string and never rewrite it. An address that the URL parser would
// change (letter case, default port, dot segments) is refused instead of being matched in two spellings.
export function isDocumentId(value:string) {
  if (!value.startsWith('https://') || /[?#\\]/.test(value) || !URL.canParse(value)) return false;
  const url=new URL(value);
  return url.href===value && !url.username && !url.password && url.pathname!=='/';
}
export const clientIdentifier=taskcupUnion([idSchema,z.string().max(2048).refine(isDocumentId)]);

// The internal ID of a client with a metadata document does not identify it in the protocol.
export function clientMatch(identifier:string) {
  return isDocumentId(identifier)?'c.metadata_url=$1':'c.metadata_url IS NULL AND c.id=$1';
}

const loopback=/^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?(\/.*)?$/;
// A native application picks its loopback port at run time (RFC 8252, section 7.3). Everything else is exact.
export function matchesRedirect(registered:string,requested:string) {
  if (registered===requested) return true;
  const [expected,actual]=[loopback.exec(registered),loopback.exec(requested)];
  return !!expected && !!actual && URL.canParse(requested) && expected[1]===actual[1] && expected[2]===actual[2];
}
