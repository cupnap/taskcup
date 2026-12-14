import {OutboundClient} from '../../../apps/api/src/core/outbound.ts';
import {RecordingStore} from './recording.ts';
import {createLoomService,loomAsset} from './service.ts';

function required(name:string) {
  const value=process.env[name];
  if (!value) throw Error('Set '+name);
  return value;
}

const origin=new URL(required('LOOM_PLUGIN_ORIGIN')).origin;
const taskcupOrigin=new URL(required('TASKCUP_WEB_ORIGIN')).origin;
const taskcup=new URL(required('TASKCUP_API_URL'));
const storeKey=Buffer.from(required('LOOM_STORE_KEY'),'base64url');
const appId=required('LOOM_PUBLIC_APP_ID');
const storageFile=required('LOOM_DATABASE');
if (![origin,taskcupOrigin].every(value=>value.startsWith('https://') || value.startsWith('http://')))
  throw Error('LOOM_PLUGIN_ORIGIN and TASKCUP_WEB_ORIGIN must be HTTP(S) origins');
if (new URL(origin).hostname===new URL(taskcupOrigin).hostname) throw Error('Use a separate Loom plugin hostname');
if (!['http:','https:'].includes(taskcup.protocol) || taskcup.username || taskcup.password || taskcup.search || taskcup.hash)
  throw Error('TASKCUP_API_URL must point to the Taskcup API');
process.umask(0o077);
const store=new RecordingStore(storageFile,storeKey);
const outbound=new OutboundClient();
const verify=new URL(taskcup.href.replace(/\/$/,'')+'/plugins/verify-install');
const service=createLoomService(store,{origin,appId,asset:loomAsset,async verifyInstall(digest,proof) {
  const response=await outbound.request(verify.href,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({digest,proof}),captureBytes:1});
  return response.status===204;
}});
service.listen(Number(process.env.PORT??3400),'0.0.0.0');
const cleanup=setInterval(()=>store.prune(Math.floor(Date.now()/1000)),60000);
cleanup.unref();
function shutdown() { clearInterval(cleanup); service.close(()=>store.close()); }
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
