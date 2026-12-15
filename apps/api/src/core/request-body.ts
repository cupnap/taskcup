import type {IncomingMessage} from 'node:http';
import type {NestExpressApplication} from '@nestjs/platform-express';
import {json, raw, Router, urlencoded, type Request, type Response, type NextFunction} from 'express';
import {requestLimits, type Actor} from '@taskcup/shared';
import {authenticatedDocumentBodyKey, documentBodyKey, jsonValueBodyKey} from './api-schema';
import {ApiError, isScimPath} from './errors';
import {healthProbe} from './health-probe';
import {apiRoutePatterns} from './route-patterns';

const standardBytes = 100 * 1024;
const formBody = urlencoded({limit: standardBytes, extended: true});
export const demoEntryBody = json({limit:'1kb', inflate:false});
export const demoActionBody = json({limit:'24kb', inflate:false});

// Providers sign the original bytes. These existing callback limits apply to
// raw bytes only and the callbacks verify the signatures before decoding them.
const signedCallbacks = [
  raw({limit:'8kb',inflate:false,type: req => req.method === 'POST'
    && /^\/api\/plugins\/web\/[^/?]+\/?(?:\?|$)/i.test(req.url ?? '')}),
  raw({limit: '4mb', inflate: false,
    type: req => req.method === 'POST' && /^\/api\/vcs\/hooks\/[^/?]+\/?(?:\?|$)/i.test(req.url ?? '')}),
  raw({limit: '1mb', inflate: false,
    type: req => req.method === 'POST'
      && /^application\/(?:json|x-www-form-urlencoded)(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')
      && /^\/api\/chat\/slack\/[^/?]+\/(?:events|commands|interactions)\/?(?:\?|$)/i.test(req.url ?? '')}),
  raw({limit: '256kb', inflate: false,
    type: req => req.method === 'POST'
      && (/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')
        && /^\/api\/(?:incidents|crm)\/hooks\/[^/?]+\/?(?:\?|$)/i.test(req.url ?? '')
        || /^(?:application|text)\/xml(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')
        && /^\/api\/crm\/hooks\/[^/?]+\/?(?:\?|$)/i.test(req.url ?? ''))}),
];

export function registerRequestBodyParsers(app: NestExpressApplication) {
  const pathsFor = (key: symbol) => apiRoutePatterns(app, handler => Reflect.hasMetadata(key, handler), 'i');
  const jsonValues = pathsFor(jsonValueBodyKey);
  const documentWrites = pathsFor(documentBodyKey);
  const authenticatedWrites = pathsFor(authenticatedDocumentBodyKey);
  const matchesJson = (patterns: typeof jsonValues) => (request: IncomingMessage) => {
    const req = request as Request;
    return Boolean(req.is('application/json') && patterns.get(req.method)?.test(req.path));
  };

  const parsers = Router();
  parsers.use(json({limit: standardBytes, type: req => isScimPath((req as Request).path) &&
    /^application\/(?:scim\+)?json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')}));
  parsers.use(...signedCallbacks);
  // Only property values accept top-level JSON primitives.
  parsers.use(raw({limit: standardBytes, type: req => req.method === 'PUT'
    && /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')
    && /^(?:\/api\/(?:issues\/[^/?]+|projects\/[^/?]+|users\/[^/?]+|plugins)|\/rest\/api\/3\/project\/[^/?]+)\/properties\/[^/?]+\/?(?:\?|$)/i.test(req.url ?? '')}));
  parsers.use(json({limit: standardBytes, strict: false, type: matchesJson(jsonValues)}));
  // Keep the existing document budget for clients such as anonymous issue reporters.
  parsers.use(json({limit: requestLimits.jsonBytes, inflate: false, type: matchesJson(documentWrites)}));
  parsers.use(json({limit: standardBytes}), formBody);

  app.use((req: Request, res: Response, next: NextFunction) => {
    // The guard reads authenticated documents. MCP handles its own admission and buffering.
    if (healthProbe(req.method,req.path) || authenticatedWrites.get(req.method)?.test(req.path) || /^\/mcp\/?$/i.test(req.path)) next();
    else parsers(req, res, next);
  });
}

export function readAuthenticatedDocumentBody(handler: Function, request: Request & {actor?: Actor}) {
  const limit: number | undefined = Reflect.getMetadata(authenticatedDocumentBodyKey, handler);
  if (limit === undefined) return;
  if (!request.actor || request.actor.anonymous) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  // Express bounds the decompressed bytes before JSON.parse.
  const parse = request.is('application/x-www-form-urlencoded') ? formBody : json({limit});
  return new Promise<void>((resolve, reject) => parse(request, request.res!, error => {
    if (error) reject(error);
    else resolve();
  }));
}
