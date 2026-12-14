import type {INestApplication} from '@nestjs/common';
import {apiRoutePatterns} from './route-patterns';
import type {Request,RequestHandler} from 'express';
import {actionRules} from '@taskcup/shared';
import {isSessionOnly,routeAccess} from './routes';

function bearerRoute(handler:Function,controller:Function) {
  const policy=routeAccess(handler,controller);
  if (!policy || !('action' in policy) || isSessionOnly(handler,controller)) return false;
  const rule=actionRules[policy.action];
  return !!rule.tokenScope && rule.tokenScope!=='system:admin' && !rule.pluginCredential &&
    policy.action!=='oauth.register' && !policy.action.startsWith('webhook.');
}

function browserRequest(req:Request) {
  const origin=req.get('origin');
  return origin && /^https?:\/\//.test(origin) && origin!==process.env.APP_ORIGIN &&
    req.get('cookie')===undefined && req.get('x-taskcup-plugin')===undefined;
}

// Set actual response headers against the handler chosen by Nest, including its
// error responses so a browser can distinguish an expired token from a denied scope.
export function oauthResourceCors(req:Request,handler:Function,controller:Function) {
  if (/^\/mcp\/?$/i.test(req.path) || !browserRequest(req) || !/^Bearer +toa_[A-Za-z0-9_-]{43}$/i.test(req.get('Authorization')??'') ||
      /^\/api\/(?:admin|auth)(?:\/|$)/i.test(req.path) || !bearerRoute(handler,controller)) return;
  req.res?.vary('Origin');
  req.res?.set({'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'WWW-Authenticate','Cache-Control':'no-store'});
}

const publicReads=new Set(['/.well-known/openid-configuration','/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/api','/.well-known/oauth-protected-resource/mcp','/api/oauth/jwks']);
export function oauthBrowserCors(app:INestApplication):RequestHandler {
  const resources=apiRoutePatterns(app,(handler,controller,parts)=>
    parts[0]!=='admin' && parts[0]!=='auth' && parts[0]!=='mcp' && bearerRoute(handler,controller));
  return (req,res,next)=>{
    if (!browserRequest(req)) return next();
    const preflight=req.method==='OPTIONS';
    const method=preflight?req.get('access-control-request-method')??'':req.method;
    const path=req.path.replace(/\/$/,'');
    const registration=method==='POST' && path==='/api/oauth/register' && !req.get('authorization') &&
      (!preflight || !(req.get('access-control-request-headers')??'').toLowerCase().includes('authorization'));
    const open=registration || (method==='GET' && publicReads.has(path)) || (method==='POST' && path==='/api/oauth/token');
    if (preflight) {
      if (!open && !resources.get(method)?.test(path)) return next();
      const requested=(req.get('access-control-request-headers')??'').toLowerCase().split(',').map(key=>key.trim()).filter(Boolean);
      if ((!open && !requested.includes('authorization')) ||
          requested.some(key=>key!=='authorization' && key!=='content-type')) return next();
      res.vary('Access-Control-Request-Method');
      res.vary('Access-Control-Request-Headers');
      res.set({'Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':method,
        'Access-Control-Max-Age':'600','Access-Control-Allow-Origin':'*'});
      res.status(204).end();
      return;
    }
    if (open) {
      res.vary('Origin');
      res.set('Access-Control-Allow-Origin','*');
      if (!publicReads.has(path)) res.set('Cache-Control','no-store');
    }
    next();
  };
}
