import type {ImportJobOptions} from '@taskcup/shared';
import type {Client} from 'pg';
import {streamJson,type JsonPath} from '../json-stream';
import {parsedSource,type DocumentBatch} from '../parser-documents';
import {invalidProvider,object,person,type Row} from './fields';
import * as convert from './json';

type Provider = Exclude<ImportJobOptions['format'],'csv'|'json'|'trac'>;
const rank = {
  trello:['cards'],asana:['','data','tasks'],monday:['','items','items_page.items','items_page_by_column_values.items','boards.#.items_page.items','boards.#.items'],
  clickup:['','tasks'],bugzilla:['','bugs'],github:['','issues','items'],mantis:['','issues'],redmine:['','issues'],pivotal:['','stories'],fogbugz:['','cases','data.cases'],
} satisfies Record<Provider,string[]>;
const contexts = new Set(['members','lists','actions']);
const metadata:Record<Provider,string[]> = {
  trello:['id','shortLink'],asana:['project.gid','project.id','project_gid'],monday:['board.id','boards.#.id','id'],
  clickup:['list.id','list_id','space.id'],bugzilla:['urlbase','base_url'],github:['repository.url','repository.full_name','repository_url','repository'],
  mantis:['base_url'],redmine:['base_url'],
  pivotal:['project.id','project_id'],fogbugz:['base_url'],
};

const pathName = (path:JsonPath) => path.map(part => typeof part==='number' ? '#' : part).join('.');

function providerRoot(provider:Provider,path:JsonPath):JsonPath {
  return provider==='monday' && path[0]==='data' ? path.slice(1) : path;
}

function nested(paths:string[],value:string) {
  return paths.some(candidate => candidate.startsWith(value ? value+'.' : ''));
}

function githubRepository(value:unknown) {
  const id = parsedSource(value);
  if (!id) return;
  try {
    const url = new URL(id);
    if (!['http:','https:'].includes(url.protocol)) return;
    const path = url.pathname.replace(/\/$/,'').toLowerCase();
    const root = path.includes('/repos/') ? path.replace(/^.*\/repos\//u,'') : path.slice(1);
    return (url.hostname==='api.github.com' || url.hostname==='github.com' ? 'github.com' : url.host)+':'+root;
  } catch {
    if (/^[\w.-]+\/[\w.-]+$/u.test(id)) return 'github.com:'+id.toLowerCase();
  }
}

export function providerAddress(value:unknown) {
  const id = parsedSource(value);
  if (!id) return;
  try {
    const url = new URL(id);
    if (['http:','https:'].includes(url.protocol)) return url.origin+url.pathname.replace(/\/$/u,'');
  } catch { return; }
}

class SourceIdentity {
  private readonly keys = new Map<string,string|null>();
  constructor(private readonly provider:Provider) {}

  observe(key:string,value:unknown) {
    const id = this.provider==='github' ? githubRepository(value) : key.includes('url') ? providerAddress(value) : parsedSource(value);
    if (!id) return;
    const prior = this.keys.get(key);
    this.keys.set(key,prior === undefined || prior === id ? id : null);
  }

  row(value:unknown) {
    const row = object(value);
    if (this.provider==='github') this.observe('row.url',row.repository_url ?? object(row.repository).url ?? object(row.repository).full_name);
    if (this.provider==='asana') {
      const membership = Array.isArray(row.memberships) && row.memberships.length===1 ? object(row.memberships[0]) : {};
      this.observe('row.project',object(row.project ?? membership.project).gid);
    }
    if (this.provider==='clickup') this.observe('row.project',object(row.list).id);
    if (this.provider==='pivotal') this.observe('row.project',row.project_id);
  }

  get value() {
    for (const key of [...metadata[this.provider],'row.url','row.project']) {
      const value = this.keys.get(key);
      if (value) return value;
    }
  }
}

type Input = {group_no:number;kind:string;key:string|null;value:string};
class ProviderSpool {
  private rows:Input[] = [];
  private bytes = 0;
  private page = 0;

  constructor(private readonly client:Client) {}

  async start() {
    await this.client.query(`CREATE TEMP TABLE import_provider_rows (
      sequence int GENERATED ALWAYS AS IDENTITY, page int NOT NULL,group_no int NOT NULL,
      kind text NOT NULL,key text,value text NOT NULL)`);
  }

  async push(group:number,kind:string,key:string|null,value:unknown) {
    const stored = JSON.stringify(value);
    if (this.rows.length>=512 || this.bytes+stored.length>512*1024) await this.flush();
    this.rows.push({group_no:group,kind,key,value:stored});
    this.bytes += stored.length;
  }

  async flush() {
    if (!this.rows.length) return;
    await this.client.query(`INSERT INTO import_provider_rows(page,group_no,kind,key,value)
      SELECT $2,group_no,kind,key,value FROM jsonb_to_recordset($1::jsonb) AS r(group_no int,kind text,key text,value text)`,
      [JSON.stringify(this.rows),++this.page]);
    this.rows = [];
    this.bytes = 0;
  }

  async finish() {
    await this.flush();
    await this.client.query(`CREATE INDEX ON import_provider_rows(kind,page,group_no,sequence);
      CREATE INDEX ON import_provider_rows(kind,key,sequence)`);
  }

  async *read(groups:number[]) {
    let next = 0;
    for (;;) {
      const {rows} = await this.client.query<{page:number;value:string}>(
        `SELECT page,value FROM import_provider_rows WHERE kind='items' AND group_no=ANY($1::int[])
          AND page=(SELECT min(page) FROM import_provider_rows WHERE kind='items' AND group_no=ANY($1::int[]) AND page>$2)
          ORDER BY sequence`,[groups,next],
      );
      if (!rows.length) return;
      next = rows.at(-1)!.page;
      yield rows.map(row => JSON.parse(row.value) as unknown);
    }
  }

  async *trello(cards:unknown[]):AsyncGenerator<Row[]> {
    const members = new Set<string>();
    const lists = new Set<string>();
    const ids = new Set<string>();
    for (const value of cards) {
      const card = object(value);
      const id = parsedSource(card.id);
      const list = parsedSource(card.idList);
      const member = parsedSource(Array.isArray(card.idMembers) ? card.idMembers[0] : undefined);
      if (id) ids.add(id);
      if (list) lists.add(list);
      if (member) members.add(member);
    }
    const selected = `SELECT DISTINCT ON(key) kind,value,sequence FROM import_provider_rows
       WHERE kind='lists' AND key=ANY($1::text[]) ORDER BY key,sequence DESC`;
    const action = `SELECT item.kind,item.value,item.sequence FROM unnest($2::text[]) AS cards(id)
       CROSS JOIN LATERAL (SELECT kind,value,sequence FROM import_provider_rows WHERE kind='actions' AND key=cards.id
         ORDER BY sequence LIMIT 101) item`;
    const member = `SELECT DISTINCT ON(key) kind,value,sequence FROM import_provider_rows
       WHERE kind='members' AND key=ANY($3::text[]) ORDER BY key,sequence DESC`;
    const context = `(${selected}) UNION ALL (${action}) UNION ALL (${member})`;
    const params = [[...lists],[...ids],[...members]];
    const {rows:[size]} = await this.client.query<{bytes:number}>(
      `SELECT coalesce(sum(octet_length(value)),0)::float8 AS bytes FROM (${context}) context`,params,
    );
    if (size!.bytes>512*1024 && cards.length>1) {
      const middle = cards.length>>1;
      yield* this.trello(cards.slice(0,middle));
      yield* this.trello(cards.slice(middle));
      return;
    }
    const {rows} = await this.client.query<{kind:string;value:string}>(context+' ORDER BY sequence',params);
    const extras:Record<string,unknown[]> = {lists:[],actions:[],members:[]};
    const authors = new Set<string>();
    for (const {kind,value} of rows) {
      const parsed = JSON.parse(value) as unknown;
      extras[kind]!.push(parsed);
      const actor = kind==='actions' ? parsedSource(object(parsed).idMemberCreator) : undefined;
      if (actor) authors.add(actor);
    }
    if (authors.size) {
      const {rows} = await this.client.query<{value:string}>(`SELECT DISTINCT ON(key) value FROM import_provider_rows
        WHERE kind='members' AND key=ANY($1::text[]) ORDER BY key,sequence DESC`,[[...authors]]);
      extras.members!.push(...rows.map(row => JSON.parse(row.value) as unknown));
    }
    yield convert.trello({cards,...extras});
  }
}

function contextRow(kind:string,value:unknown) {
  const row = object(value);
  const clip = (input:unknown,size:number) => typeof input==='string' ? input.slice(0,size) : undefined;
  if (kind==='lists' || kind==='members') {
    const id = parsedSource(row.id);
    if (!id) return;
    return {key:id,value:kind==='lists' ? {id,name:clip(row.name,256)} : {id,username:clip(person(row),256)}};
  }
  const data = object(row.data);
  const card = parsedSource(object(data.card).id);
  const text = clip(data.text,20_001);
  if (row.type!=='commentCard' || !card || !text?.trim()) return;
  return {key:card,value:{type:'commentCard',data:{card:{id:card},text},date:clip(row.date,128),
    memberCreator:clip(person(row.memberCreator),256),idMemberCreator:parsedSource(row.idMemberCreator)}};
}

function match(provider:Provider,path:JsonPath) {
  const leaves = rank[provider];
  const meta = metadata[provider];
  const name = pathName(path);
  if (!path.length || leaves.includes(name) || nested(leaves,name) || nested(meta,name) || provider==='trello' && contexts.has(name)) return 'walk';
  if (meta.includes(name) || provider==='redmine' && name==='issue') return 'capture';
  const parent = pathName(path.slice(0,-1));
  return typeof path.at(-1)==='number' && (leaves.includes(parent) || provider==='trello' && contexts.has(parent)) ? 'capture' : 'ignore';
}

export async function* providerJson(client:Client,provider:Provider,source:AsyncIterable<string>):AsyncGenerator<DocumentBatch> {
  const spool = new ProviderSpool(client);
  const scopes = new SourceIdentity(provider);
  const found = new Set<number>();
  const routes = rank[provider];
  await spool.start();
  for await (const event of streamJson(source,path => provider==='monday' && path.length===1 && path[0]==='data' ? 'walk' : match(provider,providerRoot(provider,path)))) {
    const path = providerRoot(provider,event.path);
    const name = pathName(path);
    const group = routes.indexOf(name);
    if (event.kind === 'open' && event.type === 'array' && group>=0) found.add(group);
    if (event.kind !== 'value') continue;
    if (metadata[provider].includes(name)) scopes.observe(name,event.value);
    const parent = pathName(path.slice(0,-1));
    const collection = routes.indexOf(parent);
    if (provider==='redmine' && name==='issue') {
      found.add(routes.length);
      await spool.push(routes.length,'items',null,event.value);
    } else if (collection>=0 && typeof path.at(-1)==='number') {
      scopes.row(event.value);
      await spool.push(collection,'items',null,event.value);
    } else if (provider==='trello' && contexts.has(parent) && typeof path.at(-1)==='number') {
      const context = contextRow(parent,event.value);
      if (context) await spool.push(-1,parent,context.key,context.value);
    }
  }
  if (!found.size) throw invalidProvider();
  await spool.finish();
  // monday board exports can mix the direct collection and the paged form in different boards.
  const preferred = Math.min(...found);
  const groups = provider==='monday' && preferred>=4 ? [4,5].filter(group => found.has(group)) : [preferred];
  if (scopes.value) yield {sourceNamespace:scopes.value};
  for await (const rows of spool.read(groups)) {
    if (provider==='trello') for await (const issues of spool.trello(rows)) yield {issues};
    else yield {issues:convert[provider](rows)};
  }
}
