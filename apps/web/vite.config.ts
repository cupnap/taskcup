import {defineConfig,normalizePath,type Plugin,type ServerOptions,type ViteDevServer} from 'vite';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {ClientRequest,IncomingMessage} from 'node:http';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import react from '@vitejs/plugin-react';
import {dependencyNotices,noticesFile} from '../../scripts/third-party-notices.mjs';
import {deniedDocument,isDocumentRequest} from './network-denial';
import {frameShell} from './frame-shell';
import {pwaAssets} from './pwa-assets';

// Vite injects this fixed module into development HTML for React refresh.
const refreshHash=createHash('sha256').update(react.preambleCode.replace('__BASE__','/')).digest('base64');
const securityHeaders=(development: boolean) => ({
  'Content-Security-Policy':["default-src 'self'","script-src 'self'"+(development?" 'sha256-"+refreshHash+"'":''),
    "style-src 'self' 'unsafe-inline'","img-src 'self' data: blob: https:","object-src 'none'","base-uri 'none'",
    "frame-src 'self'","frame-ancestors 'self'","form-action 'self'"].join('; '),
  'X-Frame-Options':'SAMEORIGIN','X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer','Strict-Transport-Security':'max-age=31536000',
});
const apiProxyPath = '^/(?:mcp/?(?:[?]|$)|(?:api|rest)(?:/|[?]|$)|metrics(?:[?]|$))';
const oauthMetadataPath = '^/[.]well-known/(?:openid-configuration|oauth-authorization-server|oauth-protected-resource(?:/(?:api|mcp))?)(?:[?]|$)';
const apiRequest = new RegExp(apiProxyPath);
const appAssets = /^\/(?:frame-policy\.js|project-archive-download\/worker\.js|assets\/[\w.-]+\.(?:js|css|svg|woff2?)|@react-refresh|@vite\/(?:client|env)|node_modules\/\.vite\/deps\/[\w.@-]+\.js|src\/(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?js|tsx?|css|svg))$/;
const projectArchive = /^\/api\/projects\/[^/]+\/site-export\/archive(?:[?]|$)/;
const viteDirectory = dirname(createRequire(import.meta.url).resolve('vite/package.json'));
const viteEnvironment = '/@fs' + normalizePath(join(viteDirectory,'dist/client/env.mjs'));

function assetOrigin() {
  const configured = process.env.TASKCUP_CDN_ORIGIN;
  if (!configured) return '';
  const url = new URL(configured);
  if (url.protocol !== 'https:' || configured !== url.origin)
    throw Error('TASKCUP_CDN_ORIGIN must be an HTTPS origin without a trailing slash');
  return url.origin;
}
const cdnOrigin = assetOrigin();
const releaseMetadata: Plugin = {
  name:'taskcup-release-metadata',
  generateBundle() {
    this.emitFile({type:'asset',fileName:'taskcup-build.json',source:JSON.stringify({cdnOrigin})});
  },
};
const releaseNotices: Plugin = {
  name:'taskcup-release-notices',
  generateBundle() {
    this.emitFile({type:'asset',fileName:noticesFile,source:browserNotices()});
    this.emitFile({type:'asset',fileName:'LICENSE.txt',source:readFileSync(new URL('../../LICENSE',import.meta.url))});
  },
  configureServer(server) {
    let text:string|undefined;
    server.middlewares.use((request,response,next)=>{
      if (request.url?.split('?',1)[0]!=='/'+noticesFile || !['GET','HEAD'].includes(request.method??'')) {
        next();
        return;
      }
      text ??= browserNotices();
      response.setHeader('Content-Type','text/plain; charset=utf-8');
      response.end(request.method==='HEAD'?undefined:text);
    });
  },
};

function browserNotices() {
  return dependencyNotices(fileURLToPath(new URL('.',import.meta.url)),{bundle:['vite']});
}

function checkAdmission(req: IncomingMessage) {
  const path = req.url?.split('?',1)[0] ?? '';
  const readOnly = req.method === 'GET' || req.method === 'HEAD';
  // The status page shares the SPA bundle. Only its document and static resources
  // use the status admission policy, which can evaluate a cached network restriction.
  const appResource = !isDocumentRequest(req.headers) && (appAssets.test(path) || path === viteEnvironment);
  const status = readOnly && (/^\/status\/?$/i.test(path) || appResource);
  const endpoint = status ? '/api/status' : '/api/policies/admission';
  return fetch('http://api:3000' + endpoint,{
    method:status ? 'HEAD' : 'GET',
    headers:{'x-forwarded-for':req.socket.remoteAddress??'','x-taskcup-network-probe':'1'},
    signal:AbortSignal.timeout(5000),
  });
}

function forwardAddress(outgoing:ClientRequest,incoming:IncomingMessage){
  outgoing.removeHeader('x-forwarded-for');
  outgoing.removeHeader('x-taskcup-network-probe');
  if (incoming.socket.remoteAddress) outgoing.setHeader('x-forwarded-for',incoming.socket.remoteAddress);
}
function configureAdmission({middlewares}:Pick<ViteDevServer,'middlewares'>, development: boolean) {
  const headers = securityHeaders(development);
  middlewares.use((req,res,next)=>{
    if (req.url==='/healthz') {res.statusCode=204;res.end();return;}
    if (apiRequest.test(req.url??'') || /^\/socket\.io(?:[/?]|$)/.test(req.url??'')) { next(); return; }
    for(const [name,value] of Object.entries(headers)) res.setHeader(name,value);
    const shell=frameShell(req.url);
    if (shell) res.setHeader('Content-Security-Policy',shell.policy);
    void checkAdmission(req).then(async result=>{
      if (result.ok && shell) {
        await result.body?.cancel();
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.setHeader('Cache-Control','no-store');
        res.end(shell.body);
        return;
      }
      if (result.ok) { next(); return; }
      res.statusCode=result.status===403?403:503;
      res.setHeader('Cache-Control','no-store');
      if (result.status===403 && isDocumentRequest(req.headers)) {
        await result.body?.cancel();
        res.setHeader('Vary','Accept, Accept-Language, Sec-Fetch-Dest');
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end(deniedDocument(req.headers['accept-language']));
      } else {
        res.setHeader('Content-Type','application/json');
        res.end(await result.text());
      }
    }).catch(()=>{res.statusCode=503;res.end();});
  });
}
const admission:Plugin={
  name:'taskcup-product-admission',
  configureServer:server=>configureAdmission(server,true),
  configurePreviewServer:server=>configureAdmission(server,false),
};

const proxy: NonNullable<ServerOptions['proxy']> = {
  [apiProxyPath + '|' + oauthMetadataPath]: {
    target: 'http://api:3000',
    configure(proxy) {
      proxy.on('error', (_error, _request, response) => {
        if (!('writeHead' in response) || response.headersSent || response.writableEnded) return;
        response.writeHead(503, {'content-type': 'application/json', 'retry-after': '1'}).end(JSON.stringify({
          error: {code: 'SERVICE_UNAVAILABLE', message: 'API temporarily unavailable'},
        }));
      });
      proxy.on('proxyReq',(upstream,request,response)=>{
        forwardAddress(upstream,request);
        if (projectArchive.test(request.url??'')) response.once('close',()=>upstream.destroy());
      });
      proxy.on('proxyRes',(upstream,request,response)=>{
        if (projectArchive.test(request.url??'')) upstream.once('aborted',()=>response.destroy());
      });
    },
  },
  '/socket.io': {target:'http://api:3000',ws:true,configure(proxy){
    proxy.on('proxyReq',forwardAddress);
    proxy.on('proxyReqWs',forwardAddress);
  }},
};

export default defineConfig({
  plugins: [react(),admission,pwaAssets(),releaseMetadata,releaseNotices],
  experimental: {
    renderBuiltUrl(filename,{hostType,type}) {
      if (!cdnOrigin || type !== 'asset') return;
      // The browser requires the login proof worker URL to have the document's origin.
      if (hostType === 'js' && /^assets\/proof\.worker-/.test(filename))
        return {runtime:`new URL(${JSON.stringify('/'+filename)},location.origin).href`};
      return cdnOrigin+'/'+filename;
    },
  },
  optimizeDeps: { include: ['@taskcup/shared', '@taskcup/shared/proof-of-work'], force: true },
  build: {
    commonjsOptions: { include: [/packages\/shared\/dist/, /node_modules/] },
  },
  server: {host:'0.0.0.0',allowedHosts:['web'],proxy},
  preview: {host:'0.0.0.0',allowedHosts:['web'],proxy},
});
