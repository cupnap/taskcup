import type {NestExpressApplication} from '@nestjs/platform-express';
import {Router, type Request, type Response} from 'express';
import {localeSchema, matchLocale} from '@taskcup/shared';
import {z} from 'zod';
import {preferredRequestLocale} from '../../core/request-locale';
import {ApiError} from '../../core/errors';
import {demoRoutes} from '../../core/demo-routes';
import {demoActionBody, demoEntryBody} from '../../core/request-body';
import {demoSessionCookie} from '../../core/demo-mode';
import {demoCredential, DemoRequestLimited} from '../../core/demo-request-admission';
import {AccessService} from '../../core/access';
import {cookieOptions} from '../sessions';
import {DemoVisits} from './visits';

const payload = z.object({language: localeSchema}).strict();
const sameOrigin = (request: Request) => request.get('origin') === process.env.APP_ORIGIN &&
  !!process.env.APP_ORIGIN && request.get('x-taskcup-request') === '1' &&
  !['cross-site','same-site'].includes(request.get('sec-fetch-site') ?? '');
const csrf = () => new ApiError(403, 'CSRF_REJECTED', 'Request origin or CSRF header is invalid');

function locale(req: Request) {
  return (typeof req.query.lang === 'string' && matchLocale(req.query.lang)) || preferredRequestLocale(req) || 'en';
}

function prepare(res: Response) {
  res.set({
    'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow',
    'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
    'Strict-Transport-Security':'max-age=31536000',
  });
}

export function registerDemoHttp(app: NestExpressApplication) {
  const visits = app.get(DemoVisits);
  const admission = app.get(AccessService).demoRequests!;
  const routes = Router();
  routes.use((req, res, next) => {
    prepare(res);
    if (req.url.length > 4096) return next(new ApiError(400,'INVALID_INPUT','Bad Request'));
    if (req.get('authorization') !== undefined || req.get('x-taskcup-plugin') !== undefined)
      return next(new ApiError(403,'FORBIDDEN','Permission denied'));
    next();
  });
  routes.get('/api/demo', (req, res) => {
    res.vary('Accept-Language').json({language:locale(req)});
  });
  routes.get('/api/demo/session', async (req, res) => {
    await visits.session(req);
    res.json({active:true});
  });
  routes.post('/api/demo', (req, _res, next) => {
    if (!sameOrigin(req)) return next(csrf());
    if (!req.is('application/json')) return next(new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Expected application/json'));
    next();
  }, demoEntryBody, async (req, res) => {
    const parsed = payload.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400,'INVALID_INPUT','Bad Request');
    res.json(await visits.enter(req,res,parsed.data.language));
  });
  routes.get('/api/auth/setup', (_req, res) => {
    res.json({required:false,webSetupEnabled:false});
  });
  routes.post('/api/auth/logout', async (req, res) => {
    if (!sameOrigin(req)) throw csrf();
    await visits.end(req);
    res.clearCookie(demoSessionCookie(), {...cookieOptions(),sameSite:'strict'}).sendStatus(204);
  });
  for (const [endpoint, capability] of demoRoutes) {
    const [method, path] = endpoint.split(' ') as [string,string];
    routes.all(path, (req, res, next) => {
      if (req.method !== method && !(method === 'GET' && req.method === 'HEAD')) return next('route');
      if (method === 'GET') {
        // Shed excess traffic before network policy and Nest route handling.
        const key = capability === 'read' && demoCredential(req.get('cookie'));
        if (key) admission.checkQueue(key);
        return next('router');
      }
      if (!sameOrigin(req)) return next(csrf());
      const json = req.is('application/json');
      if (json) return demoActionBody(req, res, error => next(error ?? 'router'));
      // Express answers null for a request without a body, such as DELETE, whatever type it declares.
      if (json === false && req.headers['content-type'])
        return next(new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Expected application/json'));
      next('router');
    });
  }
  routes.use((req, res) => {
    if (req.path.startsWith('/api/demo')) {
      res.status(404).json({error:{code:'NOT_FOUND',message:'Not Found'}});
    } else res.status(403).json({error:{code:'FORBIDDEN',message:'Permission denied'}});
  });
  app.use(routes);
  app.use((error: unknown, req: Request, res: Response, next: (error?: unknown) => void) => {
    if (error instanceof ApiError) {
      if (error instanceof DemoRequestLimited) error.headers(res);
      else if ([429,503].includes(error.getStatus())) res.set('Retry-After','60');
      res.status(error.getStatus()).json(error.localized(locale(req)));
    } else next(error);
  });
}
