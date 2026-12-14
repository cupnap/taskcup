import {localeDirection} from '../../../packages/shared/src/modules/localization/locale-tags.ts';
import {loomCopy} from './copy.ts';
import {canonicalRecording} from './recording-url.ts';

type Context={issueKey?:string;projectId?:string;language?:string;theme?:string};
type Ticket={url:string;token:string};
type Target='comment'|'description';
type Issue={description:string;descriptionVersion:number;descriptionDocument:{type:'doc';version:1;content:unknown[]}};
const button=document.querySelector<HTMLButtonElement>('#record')!;
const insert=document.querySelector<HTMLButtonElement>('#insert')!;
const target=document.querySelector<HTMLSelectElement>('#target')!;
const status=document.querySelector<HTMLParagraphElement>('#status')!;
const context:Context={};
let polling:number|undefined;
let recorded:{url:string;target:Target}|undefined;
let sequence=0;
const replies=new Map<string,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timeout:number}>();

const text=()=>loomCopy(context.language);
function bridge<T>(type:string,fields:object={}):Promise<T> {
  const id=String(++sequence);
  return new Promise<T>((resolve,reject)=>{
    const timeout=window.setTimeout(()=>{replies.delete(id);reject(Error('TIMEOUT'));},10000);
    replies.set(id,{resolve:value=>resolve(value as T),reject,timeout});
    parent.postMessage({id,type,...fields},'*');
  });
}
async function request<T>(path:string,method='GET',body?:object) {
  return bridge<T>('request',{path,method,...(body && {body})});
}
async function remote<T>(operation:string,body:object) {
  const ticket=await bridge<Ticket>('remote',{operation});
  const response=await fetch(ticket.url,{method:'POST',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{Authorization:'Bearer '+ticket.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if (!response.ok) throw Error('UNAVAILABLE');
  return await response.json() as T;
}
function apply(next:Context) {
  Object.assign(context,next);
  document.documentElement.lang=text().language;
  document.documentElement.dir=localeDirection(text().language);
  document.documentElement.dataset.theme=context.theme;
  document.querySelector('#target-label')!.textContent=text().target;
  target.options[0]!.text=text().description;
  target.options[1]!.text=text().comment;
  button.textContent=text().prepare;
  insert.textContent=text().insert;
}
window.addEventListener('message',event=>{
  if (event.source!==parent) return;
  if (event.data?.type==='contextChanged') apply(event.data.data as Context);
  if (event.data?.type!=='response') return;
  const pending=replies.get(event.data.id);
  if (!pending) return;
  clearTimeout(pending.timeout);
  replies.delete(event.data.id);
  if (event.data.ok) pending.resolve(event.data.data);
  else pending.reject(Error(event.data.error?.code??'UNAVAILABLE'));
});

function issuePath() {
  if (!context.issueKey) throw Error('No issue context');
  return '/issues/'+encodeURIComponent(context.issueKey);
}
function stopPolling() { clearTimeout(polling); polling=undefined; }

async function poll(pollToken:string,deadline:number) {
  try {
    const result=await remote<{target:Target;url:string|null}>('record.status',{poll:pollToken});
    const url=canonicalRecording(result.url);
    if (url) {
      recorded={target:result.target,url};
      insert.hidden=false;
      status.textContent=text().ready;
    } else if (Date.now()<deadline) polling=window.setTimeout(()=>void poll(pollToken,deadline),5000);
    else status.textContent=text().error;
  } catch { status.textContent=text().error; }
}

button.addEventListener('click',async()=>{
  stopPolling();
  recorded=undefined;
  insert.hidden=true;
  button.disabled=true;
  try {
    const result=await remote<{launch:string;poll:string}>('record.start',{target:target.value});
    const launch=new URL(result.launch,location.origin);
    launch.searchParams.set('lang',text().language);
    launch.searchParams.set('theme',context.theme==='dark'?'dark':'light');
    await bridge('external',{path:launch.pathname+launch.search+launch.hash,label:text().open});
    status.textContent=text().waiting;
    polling=window.setTimeout(()=>void poll(result.poll,Date.now()+7100000),5000);
  } catch { status.textContent=text().error; }
  finally { button.disabled=false; }
});

insert.addEventListener('click',async()=>{
  if (!recorded) return;
  const {url,target}=recorded;
  insert.disabled=true;
  button.disabled=true;
  try {
    const path=issuePath();
    if (target==='comment') await request(path+'/comments','POST',{body:url});
    else {
      if (!context.projectId) throw Error('No project context');
      const [source,settings]=await Promise.all([request<Issue>(path),
        request<{renderers:{description:string}}>('/projects/'+encodeURIComponent(context.projectId)+'/editor-settings')]);
      const link={type:'paragraph',content:[{type:'text',text:url,marks:[{type:'link',attrs:{href:url}}]}]};
      const description=settings.renderers.description==='plain'
        ? [source.description,url].filter(Boolean).join('\n\n')
        : {...source.descriptionDocument,content:[...source.descriptionDocument.content,link]};
      await request(path,'PATCH',{description,descriptionVersion:source.descriptionVersion});
    }
    recorded=undefined;
    insert.hidden=true;
    status.textContent=text().added;
  } catch (error) { status.textContent=error instanceof Error && error.message==='CONFLICT'?text().conflict:text().error; }
  finally { insert.disabled=false;button.disabled=false; }
});

new ResizeObserver(()=>void bridge('resize',{height:Math.min(1250,Math.max(104,document.body.scrollHeight+26))}).catch(()=>{}))
  .observe(document.body);
button.disabled=true;
void bridge<Context>('context').then(next=>{apply(next);button.disabled=false;},()=>{status.textContent=text().error;});
