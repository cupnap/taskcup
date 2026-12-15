import 'reflect-metadata';
import { Global, Logger, Module, type INestApplication, type Type } from '@nestjs/common';
import {
  APP_FILTER,
  APP_GUARD,
  APP_INTERCEPTOR,
  DiscoveryModule,
  NestFactory,
} from '@nestjs/core';
import {
  AccessService,
  ApiFilter,
  Database,
  EventBus,
  isScimPath,
  sendScimError,
} from './core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type {AppLocale} from '@taskcup/shared';
import type {Request,Response,NextFunction} from 'express';
import {networkAllowed, ipAllowlistBypassed, statusNetworkAdmission} from './core/data-policy';
import {oauthBrowserCors} from './core/oauth-cors';
import { apiRoutePatterns, rootRouteExclusions } from './core/route-patterns';
import { registerRequestBodyParsers } from './core/request-body';
import { nativeRestOperation, nativeRestPrefix } from './core/rest-api';
import { HealthController } from './core/health';
import { healthProbe } from './core/health-probe';
import { Backfills } from './core/backfills';
import { ClusterMembership } from './core/cluster';
import { assertDatabaseAdmitsImage } from './core/image-admission';
import { SchedulerLeadership } from './core/scheduler-leadership';
import { DiagnosticJobs } from './core/diagnostics/jobs';
import { ReadQuotaInterceptor } from './core/api-admission';
import {AccessGuard} from './core/access-guard';
import { DiagnosticLogger } from './core/diagnostics/logging';
import { DiagnosticTelemetry } from './core/diagnostics/telemetry';
import {apiMessage} from './core/api-messages';
import {errorLocale, publicRequestLocale, siteLanguage} from './core/request-locale';
import { features } from './generated/features';
import {demoMode} from './core/demo-mode';
import {registerDemoHttp} from './modules/demo';
import {DemoWrites} from './core/demo-writes';

@Global()
@Module({
  controllers: [HealthController],
  providers: [
    Database,
    EventBus,
    Backfills,
    ClusterMembership,
    SchedulerLeadership,
    DiagnosticJobs,
    DiagnosticTelemetry,
    AccessService,
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_INTERCEPTOR, useClass: ReadQuotaInterceptor },
    { provide: APP_FILTER, useClass: ApiFilter },
  ],
  exports: [Database, EventBus, Backfills, AccessService, DiagnosticJobs, DiagnosticTelemetry, ClusterMembership, SchedulerLeadership],
})
class Foundation {}
const featureModules = (features as { featureModule?: Type }[])
  .flatMap(feature => feature.featureModule ? [feature.featureModule] : []);
@Module({ imports: [Foundation, DiscoveryModule, ...featureModules] })
export class ApplicationModule {}
export async function createApp(): Promise<INestApplication> {
  await assertDatabaseAdmitsImage();
  return buildApplication();
}

export async function buildApplication(): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(ApplicationModule, {
    abortOnError: false,
    bodyParser: false,
    logger: new DiagnosticLogger(),
    bufferLogs: true,
  });
  const demo = demoMode();
  const db=app.get(Database);
  const access = app.get(AccessService);
  const telemetry = app.get(DiagnosticTelemetry);
  const restExtensions = apiRoutePatterns(app, nativeRestOperation, 'i');
  app.useLogger(telemetry);
  app.use((req:Request,res:Response,next:NextFunction) => {
    let locale: Promise<AppLocale> | undefined;
    if (!demo) res.locals.resolveSiteLocale = () => locale ??= siteLanguage(db.pool).catch(() => 'en' as const);
    if (req.path === '/metrics') req.url = '/api' + req.url;
    if (!demo && req.headers.cookie && !healthProbe(req.method,req.path)) res.locals.resolveSessionLocale = async () =>
      (await access.authenticate(req.headers.cookie, false))?.language;
    if (!demo && req.path.toLowerCase().startsWith(nativeRestPrefix + '/')) {
      const suffix = req.url.slice(nativeRestPrefix.length);
      const path = '/api' + req.path.slice(nativeRestPrefix.length);
      const method = req.method === 'OPTIONS' ? req.get('Access-Control-Request-Method') ?? '' : req.method;
      if (restExtensions.get(method)?.test(path) || (method === 'HEAD' && restExtensions.get('GET')?.test(path))) {
        res.locals.nativeRestExtension = true;
        req.url = '/api' + suffix;
      }
    }
    telemetry.trackRequest(req,res,next);
  });
  if (demo) {
    registerDemoHttp(app);
    app.useGlobalInterceptors(new DemoWrites(db));
  }
  if (ipAllowlistBypassed()) Logger.warn('IP_ALLOWLIST_BYPASS=1: IP restrictions are DISABLED for the first 15 minutes of this process. Restore the allowlist and restart without the override.', 'NetworkPolicy');
  app.use((req:Request,res:Response,next:NextFunction)=>{
    const reject = async (status: number, code: string, message: string) => {
      const locale = status < 500 ? await publicRequestLocale(req) : errorLocale(req);
      res.status(status).json({error: {code, message: apiMessage(message, locale)}});
    };
    res.set({
      'Content-Security-Policy':"default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options':'nosniff','X-Frame-Options':'SAMEORIGIN',
      'Strict-Transport-Security':'max-age=31536000','Referrer-Policy':'no-referrer',
    });
    // Load balancer probes carry no product data and must also work during a database outage.
    const probe=healthProbe(req.method,req.path);
    if (probe==='live' || probe==='ready') { next(); return; }
    // Keep legacy container probes working during a network policy change.
    if (probe==='legacy' && ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress??'')
      && !req.headers['x-forwarded-for']) { next(); return; }
    if ((req.method==='GET' || req.method==='HEAD') && /^\/api\/status\/?$/i.test(req.path)) {
      res.set('Cache-Control','no-store');
      void statusNetworkAdmission(db.pool,req).then(({allowed,policyUnavailable})=>{
        if (allowed) {
          res.locals.statusPolicyUnavailable=policyUnavailable;
          next();
        } else if (allowed===false) return reject(403,'FORBIDDEN','Network access denied');
        else return reject(503,'SERVICE_UNAVAILABLE','Service unavailable');
      }).catch(next);
      return;
    }
    void networkAllowed(db.pool,req).then(allowed=>{
      if (allowed) next();
      else if (isScimPath(req.path)) sendScimError(res,403,'Network access denied');
      else return reject(403,'FORBIDDEN','Network access denied');
    }).catch(()=>{
      if (isScimPath(req.path)) sendScimError(res,503,'Network policy unavailable');
      else return reject(503,'SERVICE_UNAVAILABLE','Network policy unavailable');
    });
  });
  app.use(oauthBrowserCors(app));
  registerRequestBodyParsers(app);
  app.setGlobalPrefix('api', {exclude:rootRouteExclusions(app)});
  return app;
}
