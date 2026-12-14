import {OutboundClient} from '../../../apps/api/src/core/outbound.ts';
import {figmaServer} from './http.ts';
import {FigmaIntegration,type TaskcupRequester} from './integration.ts';
import {panelAssets} from './panel-assets.ts';
import {FigmaStore} from './store.ts';

function deploymentUrl(value:string,name:string,expectedPath:string) {
  const url=new URL(value);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    url.pathname.replace(/\/$/,'')!==expectedPath) throw Error(name+' is not a valid HTTP address');
  return url;
}

function main() {
  const taskcup=deploymentUrl(process.env.TASKCUP_API_URL??'http://api:3000/api','TASKCUP_API_URL','/api');
  const taskcupWeb=deploymentUrl(process.env.TASKCUP_WEB_ORIGIN??'http://localhost:5173','TASKCUP_WEB_ORIGIN','').origin;
  const origin=deploymentUrl(process.env.FIGMA_PLUGIN_ORIGIN??'https://figma-plugin.example.test','FIGMA_PLUGIN_ORIGIN','').origin;
  if (origin===taskcupWeb) throw Error('A separate plugin origin is required');
  const passcode=process.env.FIGMA_WEBHOOK_PASSCODE??'';
  if (passcode.length<16 || passcode.length>100) throw Error('FIGMA_WEBHOOK_PASSCODE must contain 16–100 characters');
  const file=process.env.FIGMA_DATABASE;
  if (!file) throw Error('Set FIGMA_DATABASE to a persistent database path');
  const key=process.env.FIGMA_STORAGE_KEY??'';
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw Error('Set FIGMA_STORAGE_KEY to a 32-byte base64url key');

  const storage=new FigmaStore(file,Buffer.from(key,'base64url'));
  const outbound=new OutboundClient();
  const requestTaskcup:TaskcupRequester=async (path,method,body,token)=>{
    const response=await outbound.request(taskcup.origin+'/api'+path,{method,
      headers:{...(token && {authorization:'Bearer '+token}),...(body && {'content-type':'application/json'})},
      body:body ? JSON.stringify(body) : undefined,signal:AbortSignal.timeout(3500),
    });
    return {status:response.status,body:response.body.length ? JSON.parse(response.body.toString('utf8')) : null};
  };
  const integration=new FigmaIntegration(storage,requestTaskcup,origin,passcode,Date.now,
    process.env.FIGMA_NOTIFICATION_LANGUAGE);
  const server=figmaServer(integration,panelAssets(origin));
  for (const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,()=>{
    server.close(()=>storage.close());
  });
  server.listen(Number(process.env.PORT??3202),'0.0.0.0');
}

main();
