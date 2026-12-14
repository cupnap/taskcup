import {localeDirection} from '../../../packages/shared/src/modules/localization/locale-tags.ts';
import {loomCopy} from './copy.ts';
import {createInstance} from '@loomhq/record-sdk';
import {isSupported} from '@loomhq/record-sdk/is-supported';
import {canonicalRecording} from './recording-url.ts';

const params=new URLSearchParams(location.search);
const text=loomCopy(params.get('lang'));
const theme=params.get('theme')==='dark'?'dark':'light';
document.documentElement.lang=text.language;
document.documentElement.dir=localeDirection(text.language);
document.documentElement.dataset.theme=theme;
document.title=text.title;
document.querySelector('#heading')!.textContent=text.title;
const button=document.querySelector<HTMLButtonElement>('#capture')!;
button.textContent=text.record;
const status=document.querySelector('#status')!;
const launch=location.hash.slice(1);
history.replaceState(null,'',location.pathname+location.search);

async function post<T>(path:string,body:object) {
  const response=await fetch(path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if (!response.ok) throw Error('Recorder request failed');
  return await response.json() as T;
}
async function main() {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(launch)) throw Error('Recorder launch expired');
  const {token,publicAppId}=await post<{token:string;publicAppId:string}>('/record/session',{token:launch});
  if (!(await isSupported()).supported) { status.textContent=text.unsupported; return; }
  const sdk=await createInstance({mode:'standard',publicAppId,config:{insertButtonText:text.send}});
  if (!sdk.status().success) throw Error('Recorder SDK did not start');
  const capture=sdk.configureButton({element:button});
  capture.on('insert-click',async video=>{
    const url=canonicalRecording(video.sharedUrl);
    if (!url) { status.textContent=text.recordError; return; }
    try {
      await post('/record/complete',{token,url});
      status.textContent=text.done;
    } catch { status.textContent=text.recordError; }
  });
  button.disabled=false;
  window.addEventListener('pagehide',()=>sdk.teardown(),{once:true});
}
void main().catch(()=>{ status.textContent=text.recordError; });
