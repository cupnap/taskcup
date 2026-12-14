import {figmaCopy} from '../src/copy.ts';
import {designFromUrl,type Design} from '../src/design.ts';
import {localeDirection} from '../../../packages/shared/src/modules/localization/locale-tags.ts';

type Context={issueKey:string;language?:string;theme:'light'|'dark';launch?:string};
type Reply={resolve:(value:unknown)=>void;reject:(cause:Error)=>void;timeout:number};
type State={id:string;status:'READY_FOR_DEV'|'COMPLETED'|'NONE'|null;changed:boolean;unavailable:boolean};
type Link={id:string;url:string;title:string};
type Page={items:Link[];nextCursor:string|null};
type View={id:string;design:Design;title:string};

const form=document.querySelector<HTMLFormElement>('form')!;
const input=document.querySelector<HTMLInputElement>('#design-url')!;
const button=form.querySelector<HTMLButtonElement>('button')!;
const list=document.querySelector<HTMLUListElement>('#designs')!;
const notice=document.querySelector<HTMLElement>('#notice')!;
const pending=new Map<string,Reply>();
let context:Context|undefined;
let lastRender='';
let sequence=0;
let loading=false;
let saving=false;

function bridge<T>(type:string,values:object={}):Promise<T> {
  return new Promise((resolve,reject)=>{
    const id=String(++sequence);
    const timeout=window.setTimeout(()=>{
      pending.delete(id);reject(Error('Bridge timed out'));
    },8000);
    pending.set(id,{timeout,resolve:value=>resolve(value as T),reject});
    parent.postMessage({type,id,...values},'*');
  });
}

const message=()=>figmaCopy(context?.language);
const issuePath=()=>'/issues/'+encodeURIComponent(context!.issueKey);
async function request<T>(path:string,method='GET',body?:object) {
  return bridge<T>('request',{path,method,...(body && {body})});
}

async function statuses() {
  const {url,token}=await bridge<{url:string;token:string}>('remote',{operation:'designs.state'});
  if (new URL(url).origin!==new URL(document.URL).origin) throw Error('Unexpected service origin');
  const result=await fetch(url,{method:'POST',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(4000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{}'});
  if (!result.ok) throw Error('Unable to load statuses');
  return (await result.json() as {items:State[]}).items;
}

function render(links:View[],states:State[]) {
  const text=message();
  const stamp=JSON.stringify([links,states,context?.language]);
  if (stamp===lastRender) return;
  lastRender=stamp;
  list.replaceChildren(...links.map(({id,design,title})=>{
    const li=document.createElement('li');
    const row=document.createElement('div');
    row.className='design-row';
    const a=document.createElement('a');
    a.href=design.url;
    a.target='_blank';
    a.rel='noopener noreferrer';
    a.textContent=title;
    a.setAttribute('aria-label',text.open+' · '+title);
    const state=states.find(item=>item.id===id);
    const label=state?.unavailable?text.unavailable:state?.status==='READY_FOR_DEV'?text.ready
      :state?.status==='COMPLETED'?text.complete:state?.status==='NONE'?text.none:text.unknown;
    const summary=document.createElement('span');
    summary.className='design-state';
    summary.textContent=state?.changed && !state.unavailable ? label+' · '+text.changed : label;
    row.append(a,summary);
    li.append(row);
    return li;
  }));
}

async function refresh(showSuccess=false) {
  if (loading || !context?.issueKey) return;
  loading=true;
  try {
    const links:View[]=[];
    let cursor:string|null=null;
    do {
      const page:Page=await request(issuePath()+'/external-links?kind=design&limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''));
      for (const item of page.items) {
        const design=designFromUrl(item.url);
        if (design) links.push({id:item.id,design,title:item.title});
      }
      cursor=page.nextCursor;
    } while (cursor);
    let degraded=false;
    const state=links.length ? await statuses().catch(()=>{degraded=true;return [];}) : [];
    render(links,state);
    notice.textContent=showSuccess ? message().linked : degraded ? message().degraded : links.length ? '' : message().noLinks;
  } catch {notice.textContent=message().failure;}
  finally {loading=false;}
}

function setContext(next:Context) {
  const initial=!context;
  const changed=context?.language!==next.language || context?.theme!==next.theme;
  context=next;
  document.documentElement.dataset.theme=next.theme==='dark'?'dark':'light';
  document.documentElement.lang=message().language;
  document.documentElement.dir=localeDirection(message().language);
  if (initial) notice.textContent=message().loading;
  form.querySelector('label')!.textContent=message().url;
  button.textContent=message().link;
  if (changed) void refresh();
  if (!initial) return;
  const launch=designFromUrl(next.launch);
  if (launch) input.value=launch.url;
  if (launch) void request<{actions:string[]}>(issuePath()).then(issue=>{
    form.hidden=!issue.actions.includes('links.issue.manage') || !issue.actions.includes('link.manage');
  }).catch(()=>{form.hidden=true;});
}

addEventListener('message',event=>{
  if (event.source!==parent) return;
  const data=event.data;
  if (data?.type==='contextChanged') {setContext(data.data as Context);return;}
  if (data?.type!=='response') return;
  const task=pending.get(data.id);
  if (!task) return;
  pending.delete(data.id);
  clearTimeout(task.timeout);
  if (data.ok) task.resolve(data.data);
  else task.reject(Error('Bridge request denied'));
});

form.addEventListener('submit',event=>{
  event.preventDefault();
  if (saving) return;
  const design=designFromUrl(input.value);
  if (!design) {
    input.setCustomValidity(message().invalid);
    input.reportValidity();
    return;
  }
  saving=true;
  button.disabled=true;
  void request(issuePath()+'/external-links','POST',{
    url:design.url,title:'Figma',kind:'design',display:'embed',
  }).then(()=>{
    input.value='';
    form.hidden=true;
    void refresh(true);
  },()=>{notice.textContent=message().saveError;}).finally(()=>{
    saving=false;
    button.disabled=false;
  });
});
input.oninput=()=>input.setCustomValidity('');
new ResizeObserver(()=>{
  const height=Math.min(1600,Math.max(48,Math.ceil(document.body.getBoundingClientRect().height)+8));
  void bridge('resize',{height}).catch(()=>{});
}).observe(document.body);
void bridge<Context>('context').then(setContext,()=>{notice.textContent=message().failure;});
setInterval(()=>{if (!document.hidden) void refresh();},20000);
