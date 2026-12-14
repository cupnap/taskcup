import {confluenceLocale, confluenceText} from './web/copy.ts';
export type Http = (url: URL, options: {
  method: 'GET' | 'POST'; headers: Record<string, string>; body?: string;
}) => Promise<{status: number; body: unknown; link?: string}>;

export type Connection =
  | {edition: 'cloud'; site: string; cloudId: string; accessToken: string}
  | {edition: 'data-center'; site: string; accessToken: string};
export type CloudApp = {clientId: string; clientSecret: string; callback: string; site: string};
export type CloudCredentials = {cloudId: string; accessToken: string; refreshToken: string; expiresAt: number};
type Space = {id: string; key: string; name: string};
type PageSummary = {id: string; title: string; url: string};
type Page = PageSummary & {storage: string};
type List<T> = {items: T[]; cursor: string | null};
type CreatePage = {space: string; title: string; storage: string};

export class ConfluenceError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const scopes = ['read:page:confluence','write:page:confluence','read:space:confluence','read:content-details:confluence'];
const object = (value: unknown): Record<string,unknown> => value && typeof value==='object' && !Array.isArray(value)
  ? value as Record<string,unknown> : {};
const invalid = () => new ConfluenceError(400,'INVALID_INPUT');
const unexpected = () => new ConfluenceError(502,'CONFLUENCE_RESPONSE');
const noAccess = () => new ConfluenceError(404,'NOT_FOUND');
const pageId = /^\d{1,30}$/;
const cloudId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const spaceKey = /^[A-Za-z0-9_~.-]{1,255}$/;
export function taskcupIssueKey(value: unknown): value is string {
  return typeof value==='string' && /^[A-Z][A-Z0-9_]{1,254}-[1-9]\d{0,9}$/.test(value)
    && Number(value.slice(value.indexOf('-')+1))<=2_147_483_647;
}

function site(raw: string) {
  const url=URL.canParse(raw)?new URL(raw):null;
  if (!url || !['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw invalid();
  return url.origin + url.pathname.replace(/\/+$/,'');
}

function pageTarget(c: Connection, input: string) {
  if (pageId.test(input)) return input;
  if (!URL.canParse(input)) throw invalid();
  const url=new URL(input);
  const base=new URL(site(c.site));
  const context=(base.pathname==='/'?'':base.pathname)+(c.edition==='cloud'?'/wiki':'');
  if (url.origin!==base.origin || url.username || url.password || !url.pathname.startsWith(context+'/')) throw invalid();
  const path=url.pathname.slice(context.length);
  const display=c.edition==='data-center' && /^\/display\/([^/]+)\/([^/]+)\/?$/.exec(path);
  if (display) {
    let space:string,title:string;
    try {
      space=decodeURIComponent(display[1]!);
      title=decodeURIComponent(display[2]!.replaceAll('+',' '));
    } catch {throw invalid();}
    if (!spaceKey.test(space) || !title.trim() || title.length>255 || /[\0\r\n]/.test(title)) throw invalid();
    return {space,title};
  }
  const id=path==='/pages/viewpage.action' ? url.searchParams.get('pageId')
    : /^(?:\/spaces\/[^/]+)?\/pages\/(\d{1,30})(?:\/[^/]*)?\/?$/.exec(path)?.[1];
  if (!id || !pageId.test(id)) throw invalid();
  return id;
}

function text(value: unknown, pattern?: RegExp) {
  if (typeof value!=='string' || (pattern && !pattern.test(value))) throw unexpected();
  return value;
}

function results(value: unknown) {
  const response=object(value);
  if (!Array.isArray(response.results)) throw unexpected();
  return {items:response.results as unknown[],next:object(response._links).next ?? response.next};
}

const cursorValue = /^[A-Za-z0-9_+\/=.\-~]{1,2048}$/;
const offsetValue = /^\d{1,9}$/;
function setCursor(url: URL, cursor?: string) {
  if (cursor===undefined) return;
  const [kind,value,extra]=cursor.split(':');
  const pattern=kind==='cursor'?cursorValue:kind==='start'?offsetValue:null;
  if (!pattern || !value || extra!==undefined || !pattern.test(value)) throw invalid();
  url.searchParams.set(kind!,value);
}

function nextCursor(url: URL, next: unknown, link?: string) {
  const header=link?.match(/<([^>]+)>\s*;\s*rel="?next"?(?:[;,\s]|$)/i)?.[1];
  const href=header ?? (typeof next==='string'?next:null);
  if (!href || !URL.canParse(href,url)) return null;
  const params=new URL(href,url).searchParams;
  const cursor=params.get('cursor');
  if (cursor && cursorValue.test(cursor)) return 'cursor:'+cursor;
  const offset=params.get('start');
  return offset && offsetValue.test(offset) ? 'start:'+offset : null;
}

function tokenFields(value: unknown) {
  const row=object(value);
  const expires=row.expires_in;
  if (!Number.isSafeInteger(expires) || typeof expires!=='number' || expires<=0 || expires>31_536_000) throw unexpected();
  return {
    accessToken:text(row.access_token,/^[!-~]{1,8192}$/),refreshToken:text(row.refresh_token,/^[!-~]{1,8192}$/),
    expiresAt:Date.now()+expires*1000,
  };
}

export class Confluence {
  private readonly http: Http;
  private readonly origins: {authorize: URL; api: URL};
  constructor(http: Http, origins={authorize:new URL('https://auth.atlassian.com'),api:new URL('https://api.atlassian.com')}) {
    this.http=http;
    this.origins=origins;
  }

  authorize(app: CloudApp, state: string): URL {
    const url=new URL('/authorize',this.origins.authorize);
    url.search=new URLSearchParams({audience:'api.atlassian.com',client_id:app.clientId,
      scope:[...scopes,'offline_access'].join(' '),redirect_uri:app.callback,state,response_type:'code',prompt:'consent'}).toString();
    return url;
  }

  private async call(url: URL, token: string | null, body?: object, hide=false) {
    const headers: Record<string,string>={Accept:'application/json'};
    if (token) headers.Authorization='Bearer '+token;
    if (body) headers['Content-Type']='application/json';
    const response=await this.http(url,{method:body?'POST':'GET',headers,body:body && JSON.stringify(body)})
      .catch(()=>{ throw new ConfluenceError(503,'CONFLUENCE_UNAVAILABLE'); });
    switch (response.status) {
      case 400: throw new ConfluenceError(400,'CONFLUENCE_REJECTED');
      case 401: throw new ConfluenceError(401,'CONFLUENCE_CONNECT');
      case 403: throw hide?noAccess():new ConfluenceError(403,'CONFLUENCE_FORBIDDEN');
      case 404: throw noAccess();
      case 409: throw new ConfluenceError(409,'CONFLUENCE_CONFLICT');
      case 429: throw new ConfluenceError(503,'CONFLUENCE_BUSY');
    }
    if (response.status<200 || response.status>=300) throw new ConfluenceError(503,'CONFLUENCE_UNAVAILABLE');
    return response;
  }

  private async token(app: CloudApp, fields: object) {
    const result=await this.call(new URL('/oauth/token',this.origins.authorize),null,{
      client_id:app.clientId,client_secret:app.clientSecret,...fields,
    });
    return tokenFields(result.body);
  }

  async exchange(app: CloudApp, code: string): Promise<CloudCredentials> {
    const issued=await this.token(app,{grant_type:'authorization_code',code,redirect_uri:app.callback});
    const {body}=await this.call(new URL('/oauth/token/accessible-resources',this.origins.api),issued.accessToken);
    if (!Array.isArray(body)) throw unexpected();
    const target=site(app.site);
    const resource=body.map(object).find(row=>typeof row.url==='string' && row.url.replace(/\/+$/,'')===target
      && Array.isArray(row.scopes) && scopes.every(scope=>(row.scopes as unknown[]).includes(scope)));
    if (!resource) throw new ConfluenceError(403,'CONFLUENCE_SITE_UNAVAILABLE');
    return {cloudId:text(resource.id,cloudId),...issued};
  }

  async refresh(app: CloudApp, previous: CloudCredentials): Promise<CloudCredentials> {
    const issued=await this.token(app,{grant_type:'refresh_token',refresh_token:previous.refreshToken});
    return {cloudId:previous.cloudId,...issued};
  }

  private endpoint(c: Connection, cloudPath: string, dcPath: string) {
    if (c.edition==='data-center') return new URL(site(c.site)+'/rest/api'+dcPath);
    if (!cloudId.test(c.cloudId)) throw invalid();
    return new URL('/ex/confluence/'+c.cloudId+'/wiki'+cloudPath,this.origins.api);
  }

  private summary(c: Connection, value: unknown): PageSummary {
    const page=object(value);
    const id=text(page.id,pageId);
    const prefix=c.edition==='cloud'?'/wiki':'';
    return {id,title:text(page.title),url:site(c.site)+prefix+'/pages/viewpage.action?pageId='+id};
  }

  async spaces(c: Connection, cursor?: string): Promise<List<Space>> {
    const url=this.endpoint(c,'/api/v2/spaces','/space');
    url.searchParams.set('limit','25');
    setCursor(url,cursor);
    const reply=await this.call(url,c.accessToken);
    const list=results(reply.body);
    const items=list.items.map(value=>{
      const row=object(value);
      const id=typeof row.id==='number' && Number.isSafeInteger(row.id)?String(row.id):text(row.id,pageId);
      return {id,key:text(row.key),name:text(row.name)};
    });
    return {items,cursor:nextCursor(url,list.next,reply.link)};
  }

  async create(c: Connection, input: CreatePage): Promise<PageSummary> {
    if (!(c.edition==='cloud'?pageId:spaceKey).test(input.space) || !input.title.trim() || input.title.length>255)
      throw invalid();
    const url=this.endpoint(c,'/api/v2/pages','/content');
    const content={representation:'storage',value:input.storage};
    const body=c.edition==='cloud' ? {spaceId:input.space,status:'current',title:input.title,body:content}
      : {type:'page',title:input.title,space:{key:input.space},body:{storage:content}};
    return this.summary(c,(await this.call(url,c.accessToken,body)).body);
  }

  async findCreated(c: Connection, space: string, title: string, marker: string): Promise<PageSummary | null> {
    if (!(c.edition==='cloud'?pageId:spaceKey).test(space)) throw invalid();
    const id=await this.findPageId(c,space,title);
    if (!id) return null;
    const page=await this.page(c,id);
    return page.storage.includes(marker)?{id:page.id,title:page.title,url:page.url}:null;
  }

  private async findPageId(c: Connection, space: string, title: string) {
    const url=this.endpoint(c,'/api/v2/spaces/'+space+'/pages','/content');
    url.searchParams.set('title',title);
    url.searchParams.set('status','current');
    if (c.edition==='data-center') {
      url.searchParams.set('spaceKey',space);
      url.searchParams.set('type','page');
    }
    const reply=await this.call(url,c.accessToken,undefined,true);
    const row=results(reply.body).items.map(object).find(page=>page.status==='current' && page.title===title &&
      (c.edition==='cloud' ? page.spaceId===space : page.type==='page'));
    return row ? text(row.id,pageId) : null;
  }

  async page(c: Connection, target: string): Promise<Page> {
    const reference=pageTarget(c,target);
    const id=typeof reference==='string' ? reference : await this.findPageId(c,reference.space,reference.title);
    if (!id) throw noAccess();
    const url=this.endpoint(c,'/api/v2/pages/'+id,'/content/'+id);
    url.searchParams.set(c.edition==='cloud'?'body-format':'expand',c.edition==='cloud'?'storage':'body.storage');
    const page=object((await this.call(url,c.accessToken,undefined,true)).body);
    if (page.status!=='current' || page.id!==id) throw noAccess();
    const body=object(object(page.body).storage);
    return {...this.summary(c,page),storage:text(body.value)};
  }

  async mentions(c: Connection, key: string, cursor?: string): Promise<List<PageSummary>> {
    if (!taskcupIssueKey(key)) throw invalid();
    const url=this.endpoint(c,'/rest/api/content/search','/content/search');
    url.searchParams.set('cql','type = page AND text ~ "\\"'+key+'\\""');
    url.searchParams.set('limit','25');
    setCursor(url,cursor);
    const reply=await this.call(url,c.accessToken);
    const list=results(reply.body);
    const items=list.items.filter(value=>object(value).status==='current' && object(value).type==='page')
      .map(value=>this.summary(c,value));
    return {items,cursor:nextCursor(url,list.next,reply.link)};
  }
}

const escapes: Record<string,string>={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const escape = (value: string) => value.replace(/[&<>"']/g,char=>escapes[char]!);

export function issueStorage(key: string, link: string, description: string, template: 'brief' | 'decision', locale='en') {
  if (!taskcupIssueKey(key) || !URL.canParse(link) || !['https:','http:'].includes(new URL(link).protocol)) throw invalid();
  const language = confluenceLocale(locale) ?? 'en';
  const heading = confluenceText(language, template);
  const action = confluenceText(language, template === 'decision' ? 'outcome' : 'nextSteps');
  return '<h1>'+heading+'</h1><p><a href="'+escape(link)+'">'+escape(key)+'</a></p>'+releaseStorage(description)+'<h2>'+action+'</h2><p></p>';
}

export function releaseStorage(notes: string) {
  return notes.replace(/\r\n?/g,'\n').split(/\n\s*\n/).filter(part=>part.trim())
    .map(part=>'<p>'+escape(part).replace(/\n/g,'<br />')+'</p>').join('');
}
