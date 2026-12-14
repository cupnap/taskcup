import {plainTextDocument} from '../../packages/shared/src/modules/document/plain.ts';

export type ClientRequest={path:string;method:'GET'|'POST'|'PATCH';body?:unknown;form?:Record<string,string>};
export type Transport=(request:ClientRequest,credential?:string)=>Promise<unknown>;
export type Issue={id:string;key:string;title:string;projectId:string};
export type Project={id:string;key:string;name:string};
export type PullRequest={id:string;title:string;status:string;url:string|null;number:string;repository:{name:string}};
export type Page<T>={items:T[];nextCursor:string|null};

const uuid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const issueKey=/^[a-z][a-z0-9_]{1,254}-[1-9][0-9]{0,9}$/i;
const controls=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
const invalid=()=>new ClientError(400);
export const isId=(value:unknown):value is string=>typeof value==='string' && uuid.test(value);
export const isKey=(value:unknown):value is string=>typeof value==='string' && issueKey.test(value) &&
  Number(value.split('-')[1])<=2147483647;
export const validCredential=(value:string)=>/^(?:trk|toa)_[A-Za-z0-9_-]{43}$/.test(value);

export class ClientError extends Error {
  constructor(readonly status:number) {
    super('Taskcup request failed');
  }
}

export function safeHttps(value:string):string|null {
  if (!/^https:\/\//i.test(value) || /[\\\s\p{Cc}]/u.test(value)) return null;
  try {
    const url=new URL(value);
    return url.username||url.password?null:url.href;
  } catch {return null;}
}

export function taskcupOrigin(value:string) {
  const safe=safeHttps(value.trim());
  if (!safe) throw invalid();
  const url=new URL(safe);
  if (url.pathname!=='/' || url.search || url.hash) throw invalid();
  return url.origin;
}

export function webTransport(origin:string,fetcher:typeof fetch=fetch):Transport {
  const base=taskcupOrigin(origin);
  return async ({method,path,body,form},credential) => {
    if (!path.startsWith('/api/') || credential && !validCredential(credential)) throw invalid();
    const headers:Record<string,string>={accept:'application/json'};
    if (credential) headers.authorization='Bearer '+credential;
    if (body!==undefined) headers['content-type']='application/json';
    if (form) headers['content-type']='application/x-www-form-urlencoded';
    const result=await fetcher(base+path,{
      method,headers,credentials:'omit',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(12_000),
      body:form?encoded(form):body===undefined?undefined:JSON.stringify(body),
    }).catch(()=>{throw new ClientError(503);});
    if (!result.ok) throw new ClientError(result.status);
    if (result.status===204) return undefined;
    return result.json().catch(()=>{throw new ClientError(502);}) as Promise<unknown>;
  };
}

export function encoded(input:Record<string,string>) {
  return Object.entries(input).map(([key,value])=>encodeURIComponent(key)+'='+encodeURIComponent(value)).join('&');
}

const get=(path:string):ClientRequest=>({method:'GET',path});
function page(path:string,cursor?:string,query:Record<string,string>={}) {
  return get(path+'?'+encoded({limit:'20',...query,...cursor&&{cursor}}));
}

export function issuePath(value:string) {
  const key=value.trim();
  if (!isKey(key)) throw invalid();
  return '/api/issues/'+key.toUpperCase();
}

export function searchIssues(query:string,cursor?:string) {
  const q=query.trim();
  if (!q || q.length>254&&!isKey(q) || /[\0\p{Cs}]/u.test(q)) throw invalid();
  return page('/api/issues/search',cursor,{q});
}

export function pullRequests(key:string,cursor?:string) {
  return page(issuePath(key)+'/development/request',cursor);
}

export function projects(cursor?:string) {
  return page('/api/projects',cursor);
}

export function issue(key:string) {
  return get(issuePath(key));
}

export function editorSettings(projectId:string) {
  if (!isId(projectId)) throw invalid();
  return get('/api/projects/'+projectId+'/editor-settings');
}

export function subjectText(value:string) {
  return value.replace(controls,'').replace(/\s+/gu,' ').trim().slice(0,255).replace(controls,'');
}

export function bodyText(value:string) {
  return value.replace(/\r\n?/g,'\n').replace(controls,'').trim().slice(0,20_000).replace(controls,'')
    .split('\n',4999).join('\n');
}

export function mailWrite(input:{
  projectId?:string;issueKey?:string;subject:string;body:string;renderer?:'plain'|'rich';
}):ClientRequest {
  const {issueKey:target,projectId}=input;
  if (Boolean(target)===Boolean(projectId)) throw invalid();
  const title=subjectText(input.subject);
  const body=bodyText(input.body);
  const document=(text:string)=>input.renderer==='plain'?text:plainTextDocument(text);
  if (target) {
    const text=bodyText([title,body].filter(Boolean).join('\n\n'));
    if (!text) throw invalid();
    return {path:issuePath(target)+'/comments',method:'POST',body:{body:document(text)}};
  }
  if (!isId(projectId) || !title) throw invalid();
  return {path:'/api/projects/'+projectId+'/issues',method:'POST',body:{title,description:document(body)}};
}

function field(data:unknown,key:string) {
  return data!==null && typeof data==='object' && Object.prototype.hasOwnProperty.call(data,key)
    ? (data as Record<string,unknown>)[key] : undefined;
}

export function renderer(data:unknown,key:'description'|'comment') {
  const value=field(field(data,'renderers'),key);
  if (value!=='plain' && value!=='rich') throw new ClientError(502);
  return value;
}

export function parsedIssue(data:unknown):Issue {
  const id=field(data,'id'),key=field(data,'key'),projectId=field(data,'projectId'),title=field(data,'title');
  if (!isId(id) || !isId(projectId) || !isKey(key) || typeof title!=='string') throw new ClientError(502);
  return {id,key,projectId,title};
}

export function createdIssue(data:unknown) {
  const key=field(data,'key');
  if (!isKey(key)) throw new ClientError(502);
  return {key,hidden:field(data,'hiddenBySecurity')===true};
}

export function parsedProject(data:unknown):Project {
  const id=field(data,'id'),key=field(data,'key'),name=field(data,'name');
  if (!isId(id) || typeof key!=='string' || typeof name!=='string') throw new ClientError(502);
  return {id,key,name};
}

export function parsedPullRequest(data:unknown):PullRequest {
  const id=field(data,'id'),title=field(data,'title'),status=field(data,'status'),url=field(data,'url');
  const number=field(data,'number'),name=field(field(data,'repository'),'name');
  if (!isId(id) || typeof title!=='string' || typeof status!=='string' || typeof number!=='string' ||
      typeof name!=='string' || !(url===null || typeof url==='string')) throw new ClientError(502);
  return {id,title,status,url,number,repository:{name}};
}

export function parsedPage<T>(data:unknown,parse:(item:unknown)=>T):Page<T> {
  const items=field(data,'items'),nextCursor=field(data,'nextCursor');
  if (!Array.isArray(items) || !(nextCursor===null || typeof nextCursor==='string')) throw new ClientError(502);
  return {items:items.map(parse),nextCursor};
}
