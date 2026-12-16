import {documentReferences,documentToMarkdown,mentionKey,type DocBlock,type RichDocument} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {storedDocument,storedText} from '../issues';
import {readInstallationAddresses,type InstallationAddresses} from './installation-addresses';
import {linksFor} from './providers/source-links';
import {taskcupAddress} from './providers/writeback-text';
import type {SourceDescription,SourceFile} from './project-source';

type Client=Pick<PoolClient,'query'>;
type Mark={type:string;attrs?:Record<string,unknown>};
type Node={type:string;attrs?:Record<string,unknown>;content?:Node[];text?:string;marks?:Mark[]};
type Stored={description:string;document:RichDocument|null;plain:boolean};
type Targets={siteId:string;own:InstallationAddresses;issues:ReadonlyMap<string,string|null>;cards:ReadonlyMap<string,string|null>};
type Addresses=Targets & {names:ReadonlyMap<string,string>};

const issueHref=/^\/browse\/([A-Za-z][A-Za-z0-9_]*-[1-9]\d{0,9})(?:[?#].*)?$/u;
// A source issue linked through its transfer card, as in a project whose key changed in Taskcup.
const cardHref=/^\/api\/projects\/[\da-f-]{36}\/imported-issue-cards\/([\da-f-]{36})\/([A-Za-z][A-Za-z0-9_]*-[1-9]\d{0,9})(?:[?#].*)?$/iu;
const attachmentHref=/^\/api\/issues\/[A-Za-z][A-Za-z0-9_]*-\d+\/attachments\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?:[?#].*)?$/iu;
// A file is written by its local id; a key-free projection keeps the fingerprint stable when the project key changes.
const projection={media:(id:string)=>({name:id,url:'attachment:'+id})};

export const storedDescription=(stored:Stored)=>storedDocument(storedText(stored.description,stored.document,false,stored.plain));

// The value a description is compared by: its Markdown, so a change of formatting alone is an edit too.
export function descriptionValue(stored:Stored) {
  return stored.document?documentToMarkdown(stored.document,projection):stored.description;
}

type Linked={issues:Set<string>;cards:Set<string>};
const cardKey=(href:string,siteId:string)=>{
  const card=cardHref.exec(href);
  return card?.[1]!.toLowerCase()===siteId.toLowerCase()?card[2]!.toUpperCase():undefined;
};

const linked=():Linked=>({issues:new Set(),cards:new Set()});
const texts=(attrs:Record<string,unknown>|undefined)=>Object.values(attrs??{}).filter(value=>typeof value==='string');

function collect(path:string,siteId:string,found:Linked) {
  const key=issueHref.exec(path)?.[1],card=cardKey(path,siteId);
  if (key) found.issues.add(key.toUpperCase());
  if (card) found.cards.add(card);
  return '';
}

const linkOf=(node:Node)=>node.marks?.find(mark=>mark.type==='link')?.attrs?.href;

// Formatting can split an address between neighbouring texts. A link is a text of its own, and so is everything else.
function runs(nodes:readonly Node[]) {
  const result:Node[][]=[];
  for (const node of nodes) {
    const last=result.at(-1)?.at(-1);
    if (last?.text!==undefined && node.text!==undefined && linkOf(last)===linkOf(node)) result.at(-1)!.push(node);
    else result.push([node]);
  }
  return result;
}
const joined=(run:readonly Node[])=>run.map(node=>node.text??'').join('');

function hrefs(nodes:readonly Node[]|undefined,siteId:string,own:InstallationAddresses,found:Linked) {
  for (const run of runs(nodes??[])) own.replace(joined(run),path=>collect(path,siteId,found));
  for (const node of nodes??[]) {
    for (const mark of node.marks??[]) if (mark.type==='link' && typeof mark.attrs?.href==='string')
      collect(own.path(mark.attrs.href)??mark.attrs.href,siteId,found);
    for (const text of [node.text??'',...texts(node.attrs),...(node.marks??[]).flatMap(mark=>texts(mark.attrs))])
      own.replace(text,path=>collect(path,siteId,found));
    hrefs(node.content,siteId,own,found);
  }
  return found;
}

// An address of this installation written as text becomes the source address of the issue it opens, or the issue key.
// Any other page has no name in the source.
function shownAddress(path:string,{siteId,issues,cards}:Targets) {
  const key=issueHref.exec(path)?.[1]?.toUpperCase(),card=cardKey(path,siteId);
  return key?issues.get(key)??key:card?cards.get(card)??card:'…';
}

const plainText=(text:string,targets:Targets)=>targets.own.replace(text,path=>shownAddress(path,targets));
const plainAttrs=(attrs:Record<string,unknown>,targets:Targets)=>Object.fromEntries(Object.entries(attrs)
  .map(([name,value])=>[name,typeof value==='string'?plainText(value,targets):value]));

// An address split between texts is shown in the text it starts in.
function joinSplit(nodes:readonly Node[],targets:Targets) {
  return runs(nodes).flatMap(run=>{
    const addresses=run.length>1?targets.own.find(joined(run)):[];
    if (!addresses.length) return run;
    const whole=joined(run);
    let end=0;
    return run.flatMap(node=>{
      const start=end;
      end+=node.text!.length;
      let text='',from=start;
      for (const address of addresses) if (address.end>start && address.start<end) {
        text+=whole.slice(from,Math.max(from,address.start))+(address.start>=start?shownAddress(address.path,targets):'');
        from=Math.min(end,address.end);
      }
      text+=whole.slice(from,end);
      return text?[{...node,text}]:[];
    });
  });
}

// Taskcup issue links and mentions address Taskcup records, with or without the host of this installation: a linked issue
// of this source gets its source address, other Taskcup addresses keep only their text, and a mention becomes the person's
// name, which pings nobody in the source.
function rewrite(nodes:readonly Node[]|undefined,addresses:Addresses):Node[]|undefined {
  return nodes && joinSplit(nodes,addresses).map(node=>{
    if (node.type==='mention') {
      const name=addresses.names.get(mentionKey({id:String(node.attrs?.id),kind:node.attrs?.kind==='team'?'team':undefined}));
      return {type:'text',text:name??'…'};
    }
    const {marks:own,content,text,attrs,...rest}=node;
    const marks=own?.flatMap(mark=>{
      const address=mark.type==='link' && typeof mark.attrs?.href==='string'?mark.attrs.href:undefined;
      if (address===undefined) return [mark];
      const {href:_href,...shown}=mark.attrs!,href=addresses.own.path(address)??address;
      const linkTo=(target:string)=>[{...mark,attrs:{...plainAttrs(shown,addresses),href:target}}];
      if (attachmentHref.test(href)) return linkTo(href);
      const key=issueHref.exec(href)?.[1],card=cardKey(href,addresses.siteId);
      if (key || card) {
        const target=key?addresses.issues.get(key.toUpperCase()):addresses.cards.get(card!);
        return target?linkTo(target):[];
      }
      return taskcupAddress(href)?[]:linkTo(plainText(href,addresses));
    });
    return {...rest,...attrs&&{attrs:plainAttrs(attrs,addresses)},...text!==undefined&&{text:plainText(text,addresses)},
      ...marks?.length&&{marks},...content&&{content:rewrite(content,addresses)}};
  });
}

// A Taskcup key names the Taskcup issue, even when a source issue has the same key; only a key no Taskcup issue has
// is taken for an older source key. A transfer card names the source key.
async function issueAddresses(client:Client,siteId:string,linked:Linked) {
  const issues=new Map<string,string|null>(),cards=new Map<string,string|null>();
  if (!linked.issues.size && !linked.cards.size) return {issues,cards};
  const {rows:[site]}=await client.query<{provider:string;base:string}>('SELECT provider,base_url AS base FROM peer_sites WHERE id=$1',[siteId]);
  const links=linksFor(site?.provider??''),base=site?.base??'';
  const {rows}=await client.query<{card:boolean;key:string;id:string;remoteKey:string}>(`WITH keys AS (SELECT x.key,l.id AS issue
      FROM unnest($2::text[]) x(key) LEFT JOIN LATERAL (SELECT i.id FROM issues i
        WHERE i.project_id=(SELECT p.id FROM projects p WHERE p.key=split_part(x.key,'-',1)) AND i.number=split_part(x.key,'-',2)::bigint) l ON true)
    SELECT false AS card,k.key,b.remote_id AS id,b.remote_key AS "remoteKey" FROM keys k
      JOIN peer_sync_bindings b ON b.issue_id=k.issue AND b.site_id=$1 AND b.remote_id IS NOT NULL
    UNION ALL SELECT false,k.key,b.remote_id,b.remote_key FROM keys k
      JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_key=k.key AND b.remote_id IS NOT NULL WHERE k.issue IS NULL
    UNION ALL SELECT true,b.remote_key,b.remote_id,b.remote_key FROM peer_sync_bindings b
      WHERE b.site_id=$1 AND b.remote_key=ANY($3::text[]) AND b.remote_id IS NOT NULL`,[siteId,[...linked.issues],[...linked.cards]]);
  for (const row of rows) {
    const found=row.card?cards:issues;
    if (!found.get(row.key)) found.set(row.key,links.issueByKey?.(base,row.remoteKey)??links.issueById?.(base,row.id)??null);
  }
  return {issues,cards};
}

async function mentionNames(client:Client,document:RichDocument) {
  const {mentionIds,teamIds}=documentReferences(document);
  const names=new Map<string,string>();
  if (mentionIds.length) for (const row of (await client.query<{id:string;name:string}>('SELECT id,name FROM users WHERE id=ANY($1::uuid[])',[mentionIds])).rows)
    names.set(row.id,row.name);
  if (teamIds.length) for (const row of (await client.query<{id:string;name:string}>('SELECT id,name FROM teams WHERE id=ANY($1::uuid[])',[teamIds])).rows)
    names.set(mentionKey({id:row.id,kind:'team'}),row.name);
  return names;
}

async function sourceFiles(client:Client,binding:string) {
  const {rows}=await client.query<SourceFile & {id:string}>(`SELECT r.local_id AS id,r.remote_id AS "remoteId",r.document_reference AS reference,
      a.name,a.content_type AS "mediaType" FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
      JOIN issue_attachments a ON a.id=r.local_id AND a.issue_id=b.issue_id
    WHERE r.binding_id=$1 AND r.kind='attachment' AND r.remote_id IS NOT NULL`,[binding]);
  return new Map(rows.map(({id,...file})=>[id.toLowerCase(),file]));
}

// The description a source receives: the Taskcup document with Taskcup addresses replaced, and the files the source holds.
export async function writebackDescription(client:Client,siteId:string,binding:string,stored:Stored):Promise<SourceDescription> {
  const document=storedDescription(stored);
  const content=document.content as Node[];
  const own=await readInstallationAddresses(client);
  const {issues,cards}=await issueAddresses(client,siteId,hrefs(content,siteId,own,linked()));
  const names=await mentionNames(client,document);
  const files=await sourceFiles(client,binding);
  const written=(blocks:readonly DocBlock[])=>rewrite(blocks as Node[],{siteId,own,issues,cards,names}) as DocBlock[];
  return {document:{...document,content:written(document.content)},files,written};
}

// A title is plain text, so only addresses of this installation written in it change.
export async function writebackTitle(client:Client,siteId:string,title:string) {
  const own=await readInstallationAddresses(client),found=linked();
  own.replace(title,path=>collect(path,siteId,found));
  return plainText(title,{siteId,own,...await issueAddresses(client,siteId,found)});
}
