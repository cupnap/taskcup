import {localeDirection} from '../../packages/shared/src/modules/localization/locale-tags.ts';
import {acceptToken,exchange,oauthCode,type OAuthConfig,type OAuthToken} from '../shared/oauth.ts';
import {failure,language,messages,type Language} from '../shared/messages.ts';
import {bodyText,ClientError,createdIssue,editorSettings,issue,mailWrite,parsedIssue,parsedPage,parsedProject,
  projects,renderer,subjectText,webTransport,type ClientRequest} from '../shared/taskcup.ts';

const getElement=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T;
const result=getElement<HTMLDivElement>('result');
const connect=getElement<HTMLButtonElement>('connect');
const disconnect=getElement<HTMLButtonElement>('disconnect');
const form=getElement<HTMLFormElement>('issue-form');
const project=getElement<HTMLSelectElement>('project');
const subject=getElement<HTMLInputElement>('subject');
const body=getElement<HTMLTextAreaElement>('body');
const issueKey=getElement<HTMLInputElement>('issue');
const more=getElement<HTMLButtonElement>('more');
const open=getElement<HTMLAnchorElement>('open');
const another=getElement<HTMLButtonElement>('another');
const create=getElement<HTMLButtonElement>('create');
const comment=getElement<HTMLButtonElement>('comment');
const redirectUri=new URL('./dialog.html',location.href).href;
const configuration:OAuthConfig={
  origin:TASKCUP_OUTLOOK_ORIGIN,clientId:TASKCUP_OUTLOOK_CLIENT_ID,redirectUri,refresh:false,
};
let lang:Language=language(navigator.language);
let token:OAuthToken|undefined;
let itemId:string|undefined;
let cursor:string|null=null;
let pending=false;

function display(message:string) {result.textContent=message;}
function reset() {
  token=undefined;
  itemId=undefined;
  cursor=null;
  connect.hidden=false;
  open.hidden=true;
  another.hidden=true;
  disconnect.hidden=true;
  form.hidden=true;
  form.reset();
  project.replaceChildren();
  subject.value='';
  body.value='';
  issueKey.value='';
}

async function run(work:()=>Promise<void>,button:HTMLButtonElement) {
  if (pending) return;
  pending=true;
  button.disabled=true;
  disconnect.disabled=true;
  display(messages[lang].processing);
  try {await work();}
  catch (error) {
    const status=error instanceof ClientError?error.status:503;
    if (status===401) reset();
    display(failure(lang,status));
  } finally {
    button.disabled=false;
    disconnect.disabled=false;
    pending=false;
  }
}

const bytesToUrl=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes)).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');

async function dialog() {
  const state=bytesToUrl(crypto.getRandomValues(new Uint8Array(32)));
  const verifier=bytesToUrl(crypto.getRandomValues(new Uint8Array(32)));
  const challenge=bytesToUrl(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  const start=new URL(redirectUri);
  start.search=new URLSearchParams({start:'1',state,challenge}).toString();
  const code=await new Promise<string>((resolve,reject)=>{
    Office.context.ui.displayDialogAsync(start.href,{displayInIframe:false},reply=>{
      if (reply.status!=='succeeded') {reject(new ClientError(503));return;}
      const dialog=reply.value;
      dialog.addEventHandler(Office.EventType.DialogMessageReceived,event=>{
        dialog.close();
        try {
          if (event.origin && event.origin!==location.origin) throw new ClientError(401);
          const answer=JSON.parse(event.message??'') as Record<string,string|undefined>;
          resolve(oauthCode(answer,configuration.origin,state));
        } catch {reject(new ClientError(401));}
      });
      dialog.addEventHandler(Office.EventType.DialogEventReceived,()=>reject(new ClientError(401)));
    });
  });
  return acceptToken(await webTransport(configuration.origin)(exchange(configuration,code,verifier)),false);
}

function readMessage():Promise<{id:string;subject:string;body:string}> {
  const item=Office.context.mailbox.item;
  return new Promise((resolve,reject)=>{
    if (!item || item.itemType!=='message' || !item.itemId) {reject(new ClientError(400));return;}
    item.body.getAsync('text',reply=>{
      if (reply.status!=='succeeded') {reject(new ClientError(400));return;}
      resolve({id:item.itemId,subject:subjectText(item.subject),body:bodyText(reply.value)});
    });
  });
}

function send(request:ClientRequest) {
  if (!token || token.expiresAt<=Date.now()) throw new ClientError(401);
  return webTransport(configuration.origin)(request,token.access);
}

async function loadProjects(initial=false) {
  const page=parsedPage(await send(projects(initial?undefined:cursor??undefined)),parsedProject);
  if (initial) project.replaceChildren(new Option(page.items.length?messages[lang].chooseProject:messages[lang].noProjects,'',true,true));
  for (const item of page.items) project.add(new Option(item.key+' · '+item.name,item.id));
  cursor=page.nextCursor;
  more.hidden=cursor===null;
}

function prepareForm(message:Awaited<ReturnType<typeof readMessage>>) {
  if (Office.context.mailbox.item?.itemId!==message.id) throw new ClientError(409);
  itemId=message.id;
  subject.value=message.subject||messages[lang].noSubject;
  body.value=message.body;
  issueKey.value='';
  connect.hidden=true;
  disconnect.hidden=false;
  another.hidden=true;
  open.hidden=true;
  form.hidden=false;
  display(messages[lang].linked);
  subject.focus();
}

async function signIn() {
  const message=await readMessage();
  token=await dialog();
  await loadProjects(true);
  prepareForm(message);
}

async function write(addComment:boolean) {
  const selected=Office.context.mailbox.item;
  if (!itemId || selected?.itemId!==itemId) {
    reset();
    display(messages[lang].missingMessage);
    connect.focus();
    return;
  }
  const target=issueKey.value.trim().toUpperCase();
  const projectId=addComment?parsedIssue(await send(issue(target))).projectId:project.value;
  const selectedRenderer=renderer(await send(editorSettings(projectId)),addComment?'comment':'description');
  if (Office.context.mailbox.item?.itemId!==itemId) throw new ClientError(409);
  const reply=await send(mailWrite({subject:subject.value,body:body.value,renderer:selectedRenderer,
    ...addComment?{issueKey:target}:{projectId}}));
  const created=addComment?{key:target,hidden:false}:createdIssue(reply);
  const text=messages[lang];
  display((created.hidden?text.hidden:addComment?text.saved:text.created)+' · '+created.key);
  open.href=configuration.origin+'/browse/'+created.key;
  open.hidden=created.hidden;
  another.hidden=false;
  form.hidden=true;
  subject.value='';
  body.value='';
  (created.hidden?another:open).focus();
}

function localize() {
  const text=messages[lang];
  document.documentElement.lang=lang;
  document.documentElement.dir=localeDirection(lang);
  for (const element of document.querySelectorAll<HTMLElement>('[data-label]')) {
    const key=element.dataset.label as keyof typeof text;
    element.textContent=text[key];
  }
}

localize();
if (typeof Office!=='undefined') Office.onReady(()=>{
  lang=language(Office.context.displayLanguage);
  localize();
  const ready=Office.context.mailbox.item?.itemType==='message';
  connect.disabled=!ready;
  if (!ready) display(messages[lang].missingMessage);
  connect.addEventListener('click',()=>void run(signIn,connect));
  disconnect.addEventListener('click',()=>{
    reset();
    display(messages[lang].signedOut);
    connect.focus();
  });
  more.addEventListener('click',()=>void run(async ()=>{await loadProjects();display('');},more));
  another.addEventListener('click',()=>void run(async ()=>{prepareForm(await readMessage());},another));
  form.addEventListener('submit',event=>{
    event.preventDefault();
    if (pending||create.disabled||comment.disabled) return;
    const addComment=event.submitter===comment;
    const other=addComment?create:comment;
    other.disabled=true;
    void run(()=>write(addComment),addComment?comment:create).finally(()=>{
      other.disabled=false;
    });
  });
});
else display(messages[lang].configuration);
