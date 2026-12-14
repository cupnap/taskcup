import {parseDocument} from 'htmlparser2';
import {idSchema,type Actor,type Issue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {enqueueMailNotice} from '../mail';
import type {Config} from './outgoing-config';

export const outgoingMailNotice='automation.custom-email';

const escape=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const allowed=new Set(['a','b','blockquote','br','code','div','em','h1','h2','h3','i','li','ol','p','pre','s','strong','table','tbody','td','th','thead','tr','u','ul']);
const discard=new Set(['head','iframe','math','noscript','object','script','style','svg','template','textarea','title']);
type Node=ReturnType<typeof parseDocument>['children'][number];

function safeHref(href:string|undefined) {
  if (!href || !/^https?:\/\//i.test(href) || /[\s\\\x00-\x1f\x7f]/.test(href)) return '';
  try {
    const url=new URL(href);
    return url.username || url.password ? '' : ' href="'+escape(url.href)+'"';
  } catch {return '';}
}

export function automationMailBody(config:Config<'automation.email'>) {
  const {subject,body,format}=config;
  if (format==='text') return {subject,text:body};
  const text:string[]=[];
  function sanitize(node:Node,depth:number):string {
    if (depth>40) throw new ApiError(400,'INVALID_INPUT','Email markup is nested too deeply');
    if (node.type==='text') {
      text.push(node.data);
      return escape(node.data);
    }
    if (node.type!=='tag' || discard.has(node.name)) return '';
    if (node.name==='br') {text.push('\n');return '<br>';}
    const content=node.children.map(child=>sanitize(child,depth+1)).join('');
    if (['p','li','div','blockquote','h1','h2','h3','tr'].includes(node.name)) text.push('\n');
    if (!allowed.has(node.name)) return content;
    return '<'+node.name+(node.name==='a'?safeHref(node.attribs.href):'')+'>'+content+'</'+node.name+'>';
  }
  const html=parseDocument(body).children.map(node=>sanitize(node,0)).join('');
  const plain=text.join('').trim();
  if (!plain) throw new ApiError(400,'INVALID_INPUT','Provide visible email content');
  return {subject,text:plain,html};
}

export async function enqueueAutomationMail(client:PoolClient,access:AccessService,reference:string,config:Config<'automation.email'>,
  actor:Actor,owner:Actor,projectId:string|null,issue:Omit<Issue,'actions'>|null,reserve:(count:number)=>Promise<void>) {
  const ids=new Set<string>();
  const emails=new Set<string>();
  const entries=config.to.split(/[,;\n]/).map(value=>value.trim()).filter(Boolean);
  if (entries.length>50) throw new ApiError(400,'AUTOMATION_LIMIT','Too many email recipients');
  for (const entry of entries) {
    const alias=entry.toLowerCase();
    if (alias==='assignee' && issue?.assigneeId) ids.add(issue.assigneeId);
    else if (alias==='reporter' && issue?.authorId) ids.add(issue.authorId);
    else if (alias==='watchers' && issue) {
      const scope={issueId:issue.id,projectId:issue.projectId};
      if (!await access.can(actor,'issue-extras.watchers.view',scope,client) ||
        (actor.id!==owner.id && !await access.can(owner,'issue-extras.watchers.view',scope,client)))
        throw new ApiError(403,'FORBIDDEN','Rule cannot read the watchers');
      const {rows}=await client.query<{id:string}>('SELECT user_id AS id FROM issue_watchers WHERE issue_id=$1 LIMIT 51',[issue.id]);
      for (const row of rows) ids.add(row.id);
    } else if (idSchema.safeParse(entry).success) ids.add(alias);
    else if (alias.includes('@')) emails.add(alias);
    else if (!['assignee','reporter','watchers'].includes(alias)) throw new ApiError(400,'INVALID_INPUT','Invalid email recipient');
  }
  if (ids.size+emails.size>50) throw new ApiError(400,'AUTOMATION_LIMIT','Too many email recipients');
  const {rows}=await client.query<{id:string;sysadmin:boolean}>(`SELECT u.id,u.sysadmin FROM users u
    JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    WHERE (u.id=ANY($1) OR lower(u.email)=ANY($2)) AND ${admittedAccount('u')} AND NOT u.service_account FOR SHARE OF u,v`,[[...ids],[...emails]]);
  const eligible:string[]=[];
  for (const recipient of rows) {
    if (projectId && !await access.can({...recipient,sessionId:''},issue?'issue.view':'project.view',
      {projectId,issueId:issue?.id},client,'read')) continue;
    eligible.push(recipient.id);
  }
  if (!eligible.length) throw new ApiError(400,'AUTOMATION_TARGET','No eligible email recipients');
  await reserve(eligible.length);
  for (const userId of eligible) await enqueueMailNotice(client,outgoingMailNotice,reference,userId);
}
