import {confluenceLocale, confluenceText, type ConfluenceLocale, type CopyKey} from './copy.js';

type Frame = {issueKey?:string;projectId:string;language:string;locale?:string;theme:string};
type Page = {id:string;title:string;url:string;storage?:string};
type List<T> = {items:T[];cursor:string|null};
type Version = {id:string;name:string};
type Reply = {ok:boolean;error?:{code:string};data?:unknown};
const el = <T extends HTMLElement = HTMLElement>(id:string) => document.getElementById(id) as T;
const button = (id:string) => el<HTMLButtonElement>(id);
const select = (id:string) => el<HTMLSelectElement>(id);
const input = (id:string) => el<HTMLInputElement>(id);
const form = (id:string) => el<HTMLFormElement>(id);

let locale: ConfluenceLocale = 'en';
const t = (key: CopyKey) => confluenceText(locale, key);
let context:Frame;
const release=location.pathname==='/release.html';
let cursor:string|null=null, spaceCursor:string|null=null, versionCursor:string|null=null;
let selectedButton:HTMLButtonElement|undefined;
let pending:string|undefined;
let expectedRevision:string|null=null;
let currentNotice:{key:CopyKey;error:boolean}|undefined;
let versionRequest=0;
let sequence=0;
const inflight = new Map<string,(reply:Reply)=>void>();

function bridge<T>(type:string, options:object={}) {
  const id='confluence-'+ ++sequence;
  return new Promise<T>((resolve,reject)=>{
    const timer=window.setTimeout(()=>{
      inflight.delete(id);
      reject(Error('CONFLUENCE_UNAVAILABLE'));
    },12000);
    inflight.set(id,reply=>{
      clearTimeout(timer);
      if (reply.ok) resolve(reply.data as T);
      else reject(Error(reply.error?.code??'CONFLUENCE_UNAVAILABLE'));
    });
    parent.postMessage({id,type,...options},'*');
  });
}

async function remote<T>(operation:string,body:object={}) {
  const {url,token}=await bridge<{url:string;token:string}>('remote',{operation});
  const destination=new URL(url);
  if (destination.origin!==location.origin || destination.pathname!=='/bridge/'+operation) throw Error('FORBIDDEN');
  const response=await fetch(destination,{
    method:'POST',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(12000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  const result=await response.json();
  if (!response.ok) throw Error(result?.error?.code??'CONFLUENCE_UNAVAILABLE');
  return result as T;
}

function notice(key:CopyKey,error=false) {
  currentNotice={key,error};
  el('notice').textContent=t(key);
  el('notice').dataset.error=String(error);
}

function displayError(error:unknown) {
  switch (error instanceof Error?error.message:'') {
    case 'NOT_FOUND': notice('notFound',true);break;
    case 'FORBIDDEN':
    case 'CONFLUENCE_FORBIDDEN': notice('noAccess',true);break;
    case 'INVALID_INPUT':
    case 'CONFLUENCE_REJECTED': notice('invalid',true);break;
    case 'CONFLUENCE_CONNECT': notice('disconnected',true);break;
    case 'CONFLUENCE_CONFLICT': notice('conflict',true);break;
    case 'CONFLUENCE_QUEUE_FULL': notice('queueFull',true);break;
    case 'CONFLUENCE_CONNECTION_CHANGED': notice('connectionChanged',true);break;
    default: notice('failure',true);break;
  }
}

function task(control:HTMLButtonElement, run:()=>Promise<void>) {
  if (control.disabled) return;
  control.disabled=true;
  void run().catch(displayError).finally(()=>{control.disabled=false;});
}

function translate() {
  const translations:Record<string,CopyKey>={
    'account-label':'account','refresh':'refresh','disconnect':'disconnect','pat-label':'pat','save-pat':'save',
    'mentions-label':release?'publishedNotes':'mentions','mentions-empty':'noPages','more-mentions':'more','close-preview':'close','space-label':'space',
    'template-label':'template','brief-template':'brief','decision-template':'decision','title-label':'title',
    'page-key-label':'pageKey','view-page':'viewPage',
    'more-spaces':'more','more-versions':'more','publish-label':release?'release':'create','publish-button':release?'release':'create',
    'version-label':'version','notes-label':'notes',
  };
  for (const [key,value] of Object.entries(translations)) el(key).textContent=t(value);
  for (const id of ['version','space']) {
    const placeholder=select(id).options.item(0);
    if (placeholder?.value==='') placeholder.textContent=t('select');
  }
  if (currentNotice) notice(currentNotice.key,currentNotice.error);
}

function appendOptions(field:HTMLSelectElement, options:{id:string;name:string}[], append:boolean) {
  if (!append) field.replaceChildren(new Option(t('select'),''));
  for (const item of options) field.add(new Option(item.name,item.id));
}

async function spaces(append=false) {
  const page=await remote<List<{id:string;key:string;name:string}>>('spaces.list',append?{cursor:spaceCursor}:{});
  appendOptions(select('space'),page.items.map(item=>({id:el('account').dataset.edition==='cloud'?item.id:item.key,name:item.name})),append);
  spaceCursor=page.cursor;
  button('more-spaces').hidden=!spaceCursor;
}

async function versions(append=false) {
  const route='/projects/'+context.projectId+'/versions?limit=25'+(append&&versionCursor?'&cursor='+encodeURIComponent(versionCursor):'');
  const page=await bridge<{items:Version[];nextCursor:string|null}>('request',{path:route});
  appendOptions(select('version'),page.items,append);
  versionCursor=page.nextCursor;
  button('more-versions').hidden=!versionCursor;
}

const presentedTags=new Set(['H1','H2','H3','H4','P','BR','UL','OL','LI','TABLE','THEAD','TBODY','TR','TD','TH','BLOCKQUOTE','B','I','STRONG','EM','PRE','CODE']);
const discardTags=new Set(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','SVG','MATH']);
function present(node:Node,target:HTMLElement|DocumentFragment) {
  if (node.nodeType===Node.TEXT_NODE) {target.append(document.createTextNode(node.textContent??''));return;}
  if (!(node instanceof Element) || discardTags.has(node.tagName.toUpperCase())) return;
  const host=presentedTags.has(node.tagName)?document.createElement(node.tagName.toLowerCase()):target;
  if (host!==target) target.append(host);
  for (const child of node.childNodes) present(child,host);
}

async function viewPage(id:string, source:HTMLButtonElement) {
  const page=await remote<Page>('pages.read',{pageId:id});
  const parsed=document.createElement('template');
  parsed.innerHTML=page.storage??'';
  const surface=document.createDocumentFragment();
  for (const node of parsed.content.childNodes) present(node,surface);
  el('preview-body').replaceChildren(surface);
  el('preview-title').textContent=page.title;
  el('preview').hidden=false;
  selectedButton=source;
  el('preview-title').focus();
}

function appendPage(page:Page) {
  const item=document.createElement('li');
  const open=document.createElement('button');
  open.type='button';
  open.textContent=page.title;
  if (!release) {
    open.addEventListener('click',()=>task(open,()=>viewPage(page.id,open)));
    item.append(open);
  } else {
    const link=document.createElement('a');
    const destination=new URL(page.url);
    if (!['https:','http:'].includes(destination.protocol)) return;
    link.href=destination.href;
    link.target='_blank';
    link.rel='noreferrer noopener';
    link.textContent=page.title;
    item.append(link);
  }
  el('mentions-list').append(item);
}

async function mentions(append=false) {
  const page=await remote<List<Page>>('pages.mentions',{issueKey:context.issueKey,...(append?{cursor}:{})});
  if (!append) el('mentions-list').replaceChildren();
  for (const item of page.items) appendPage(item);
  cursor=page.cursor;
  el('mentions-empty').hidden=el('mentions-list').childElementCount>0;
  button('more-mentions').hidden=!cursor;
}

async function refresh() {
  notice('loading');
  const account=await remote<{edition:string|null;revision:string|null;cloud:boolean;dataCenter:boolean;canPublish:boolean}>('connection.status');
  expectedRevision=account.revision;
  el('account').hidden=false;
  el('account').dataset.edition=account.edition??'';
  button('connect-cloud').hidden=!!account.edition || !account.cloud;
  button('disconnect').hidden=!account.edition;
  form('pat-form').hidden=!!account.edition || !account.dataCenter;
  el('mentions').hidden=release || !account.edition;
  form('find-page').hidden=release;
  el('publish').hidden=!account.edition || !account.canPublish;
  if (!account.edition) {
    notice(account.cloud||account.dataCenter?'disconnected':'settings');
    return;
  }
  notice('connected');
  if (!release) await mentions();
}

function requestId() {
  const random=crypto.getRandomValues(new Uint8Array(16));
  random[6]=(random[6]!&0x0f)|0x40;
  random[8]=(random[8]!&0x3f)|0x80;
  const hex=Array.from(random, value=>value.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

async function offerTaskcupLink(page:Page) {
  const subject=release?'/projects/'+context.projectId:'/issues/'+encodeURIComponent(context.issueKey??'');
  const scope=await bridge<{actions:string[]}>('request',{path:subject}).catch(()=>undefined);
  const writable=scope?.actions.includes(release?'links.pages.manage':'links.issue.manage') &&
    (release || scope.actions.includes('link.manage'));
  if (!writable) return;
  const control=button('link-published');
  control.hidden=false;
  control.textContent=t(release?'linkProject':'linkIssue');
  control.onclick=()=>task(control,async()=>{
    await bridge('request',{path:subject+(release?'/pages':'/external-links'),
      method:'POST',body:{url:page.url,title:page.title,kind:'page',display:'inline'}});
    control.hidden=true;
    notice('linkedPage');
  });
}

async function checkJob(id:string) {
  notice('queued');
  for (let attempt=0;attempt<20;attempt++) {
    const state=await remote<{status:string;result?:Page;errorCode?:string}>('jobs.status',{id});
    if (state.status==='completed' && state.result) {
      pending=undefined;
      el('mentions').hidden=false;
      el('mentions-empty').hidden=true;
      appendPage(state.result);
      notice('created');
      await offerTaskcupLink(state.result);
      button('publish-button').textContent=t(release?'release':'create');
      return;
    }
    if (state.status==='failed') {
      pending=undefined;
      button('publish-button').textContent=t(release?'release':'create');
      throw Error(state.errorCode??'CONFLUENCE_UNAVAILABLE');
    }
    await new Promise(resolve=>window.setTimeout(resolve,1000));
  }
  notice('waiting');
  button('publish-button').textContent=t('checkJob');
}

async function publish() {
  if (pending) {await checkJob(pending);return;}
  button('link-published').hidden=true;
  const id=requestId();
  const body={id,space:select('space').value,title:input('title').value,locale};
  if (release) {
    await remote('release.publish',{...body,versionId:select('version').value,notes:el<HTMLTextAreaElement>('notes').value});
  } else {
    await remote('pages.create',{...body,issueKey:context.issueKey,template:select('template').value});
  }
  pending=id;
  await checkJob(id);
}

async function previewNotes() {
  const version=select('version');
  const revision=++versionRequest;
  const notes=el<HTMLTextAreaElement>('notes');
  notes.value='';
  el('notes-field').hidden=true;
  if (!version.value) return;
  const path='/projects/'+context.projectId+'/versions/'+version.value+'/notes?format=text';
  const result=await bridge<{content:string}>('request',{path});
  if (revision!==versionRequest) return;
  input('title').value=(version.selectedOptions[0]?.textContent??'').slice(0,255);
  notes.value=result.content;
  el('notes-field').hidden=false;
}

function receive(frame:Frame) {
  if (!frame.projectId) return;
  const initial=!context || context.projectId!==frame.projectId || context.issueKey!==frame.issueKey;
  const nextLocale = confluenceLocale(frame.locale) ?? confluenceLocale(frame.language) ?? 'en';
  const languageChanged = nextLocale !== locale;
  context=frame;
  locale = nextLocale;
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'fa' ? 'rtl' : 'ltr';
  document.documentElement.dataset.theme=frame.theme==='dark'?'dark':'light';
  if (initial || languageChanged) translate();
  if (initial) {
    if (!release) input('title').value=frame.issueKey??'';
    void refresh().catch(displayError);
  }
}

window.addEventListener('message',event=>{
  if (event.source!==parent || !event.data) return;
  if (event.data.type==='contextChanged') receive(event.data.data as Frame);
  if (event.data.type==='response') {
    const callback=inflight.get(event.data.id);
    inflight.delete(event.data.id);
    callback?.(event.data as Reply);
  }
});
el('version-field').hidden=!release;
el('template-field').hidden=release;
select('version').required=release;
button('refresh').addEventListener('click',event=>task(event.currentTarget as HTMLButtonElement,refresh));
button('connect-cloud').addEventListener('click',event=>task(event.currentTarget as HTMLButtonElement,async ()=>{
  const result=await remote<{path:string}>('connection.oauth',{expectedRevision});
  await bridge('external',{path:result.path,label:t('continue')});
  notice('continueHint');
}));
button('disconnect').addEventListener('click',event=>task(event.currentTarget as HTMLButtonElement,async ()=>{
  await remote('connection.disconnect',{expectedRevision});
  el('preview').hidden=true;
  await refresh();
}));
form('pat-form').addEventListener('submit',event=>{
  event.preventDefault();
  task(button('save-pat'),async ()=>{
    const token=input('pat').value;
    input('pat').value='';
    await remote('connection.pat',{token,expectedRevision});
    await refresh();
  });
});
el('publish').addEventListener('toggle',()=>{
  const details=el<HTMLDetailsElement>('publish');
  if (!details.open || select('space').length) return;
  void spaces().catch(displayError);
  if (release) void versions().catch(displayError);
});
for (const [id,load] of [['more-spaces',spaces],['more-mentions',mentions],['more-versions',versions]] as const) {
  button(id).addEventListener('click',event=>task(event.currentTarget as HTMLButtonElement,()=>load(true)));
}
select('version').addEventListener('change',()=>void previewNotes().catch(displayError));
form('page-form').addEventListener('submit',event=>{event.preventDefault();task(button('publish-button'),publish);});
form('find-page').addEventListener('submit',event=>{
  event.preventDefault();
  task(button('view-page'),()=>viewPage(input('page-key').value,button('view-page')));
});
button('close-preview').addEventListener('click',()=>{
  el('preview').hidden=true;
  selectedButton?.focus();
});
void bridge<Frame>('context').then(receive,displayError);
new ResizeObserver(()=>{
  const height=Math.min(1600,Math.max(48,Math.ceil(document.body.getBoundingClientRect().height)));
  parent.postMessage({id:'confluence-height',type:'resize',height},'*');
}).observe(document.body);

export {};
