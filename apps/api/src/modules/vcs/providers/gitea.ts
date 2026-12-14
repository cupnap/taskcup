import { z } from 'zod';
import {taskcupUnion,taskcupNumber,offsetDateTimeCheck,urlCheck} from '@taskcup/shared';
import { commitHash, executionStatus, matchedKeys, nativeRecordSchema, revision } from '../ci';
import {
  header, registerAdapter, signatureMatches, type ApiQuery, type Branch, type Delivery,
  type ProviderApi, type PullRequest, type Repository, type VcsAdapter,
} from '../provider';
import { ProviderFailure } from '../provider-api';

const id = taskcupNumber().int().positive().safe();
const date = z.string().check(offsetDateTimeCheck).nullish();
const person = z.object({login:z.string().nullish(),full_name:z.string().nullish()}).nullish();
const path = z.string().regex(/^[\w.-]+\/[\w.-]+$/)
  .refine(value=>value.split('/').every(part=>part!=='.' && part!=='..'));
const repoSchema = z.object({id, name:z.string().min(1), full_name:path, html_url:z.string().check(urlCheck)});
const branch = z.object({name:z.string().min(1),commit:z.object({timestamp:date}).nullish()});
const commit = z.object({id:commitHash,message:z.string(),url:z.string().check(urlCheck).nullish(),
  timestamp:date,author:z.object({name:z.string().nullish()}).nullish()});
const pushEvent = z.object({repository:repoSchema,ref:z.string(),after:commitHash,commits:z.array(commit).max(4095)});
const refEvent = z.object({repository:repoSchema,ref:z.string().min(1),ref_type:z.enum(['branch','tag'])});
const request = z.object({
  number:id,title:z.string(),body:z.string().nullish(),state:z.enum(['open','closed']),
  merged:z.boolean().nullish(),draft:z.boolean().nullish(),updated_at:date,html_url:z.string().check(urlCheck).nullish(),
  head:z.object({ref:z.string().nullish()}).nullish(),user:person,requested_reviewers:z.array(person).max(200).nullish(),
});
const requestEvent = z.object({repository:repoSchema,pull_request:request,action:z.string()});
const requestEvents = new Set(['pull_request','pull_request_sync','pull_request_review_request']);
const workflowRun = z.object({
  id,path:z.string().nullish(),status:z.string(),conclusion:z.string().nullish(),
  display_title:z.string().nullish(),head_branch:z.string().nullish(),
  head_sha:taskcupUnion([commitHash,z.literal('')]).nullish(),html_url:z.string().nullish(),
  started_at:date,completed_at:date,created_at:date,
});
const workflowRuns = z.object({total_count:taskcupNumber().int().nonnegative(),workflow_runs:z.array(workflowRun)});

function normalizeRepository(repo:z.infer<typeof repoSchema>):Repository {
  return {externalId:String(repo.id),name:repo.name,path:repo.full_name,url:repo.html_url};
}

function link(repo:Repository, path:string) {
  return repo.url ? repo.url.replace(/\/+$/,'')+'/'+path : null;
}

function normalizeBranch(repo:Repository,name:string,deleted = false,at?:string|null):Branch {
  return {kind:'branch',name,deleted,at,url:link(repo,'src/branch/'+encodeURIComponent(name))};
}

function normalizeRequest(repo:Repository,data:z.infer<typeof request>,deleted=false):PullRequest {
  const status = data.merged ? 'merged' : deleted || data.state==='closed' ? 'closed' : data.draft ? 'draft' : 'open';
  return {kind:'request',externalId:String(data.number),title:data.title,description:data.body ?? null,
    url:data.html_url ?? link(repo,'pulls/'+data.number),sourceBranch:data.head?.ref ?? null,status,
    author:data.user?.full_name || data.user?.login || null,updatedAt:data.updated_at ?? null,
    reviewers:(data.requested_reviewers ?? []).flatMap(user=>user?.login ? [user.full_name || user.login] : []),
  };
}

function push(input:unknown):Delivery|null {
  const payload = pushEvent.parse(input);
  if (!payload.ref.startsWith('refs/heads/')) return null;
  const name = payload.ref.slice('refs/heads/'.length);
  if (!name) throw Error('Missing Gitea branch name');
  const repo = normalizeRepository(payload.repository);
  const deleted = /^0+$/.test(payload.after);
  const items:Delivery['items'] = [normalizeBranch(repo,name,deleted)];
  if (!deleted) for (const entry of payload.commits) items.push({
    kind:'commit',sha:entry.id,message:entry.message,url:entry.url ?? link(repo,'commit/'+entry.id),
    author:entry.author?.name ?? null,authorEmail:null,branch:name,at:entry.timestamp ?? null,
  });
  return {repository:repo,pusher:null,items};
}

function apiPath(api:ProviderApi,path:string) {
  return api.base.pathname.replace(/\/$/,'').endsWith('/api/v1') ? path : '/api/v1'+path;
}

function repoPath(repo:Repository) {
  return '/repos/'+path.parse(repo.path).split('/').map(encodeURIComponent).join('/');
}

async function* pages<T extends z.ZodTypeAny>(api:ProviderApi, path:string, schema:T, query:ApiQuery = {}):AsyncIterable<z.output<T>> {
  let page = await api.get(apiPath(api,path),{limit:50,...query});
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(page.url.href)) throw Error('Gitea repeated a pagination URL');
    visited.add(page.url.href);
    yield schema.parse(page.data) as z.output<T>;
    const next = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(header(page.headers,'link') ?? '')?.[1];
    if (!next) return;
    const target = new URL(next,page.url);
    if (target.origin!==page.url.origin || target.pathname!==page.url.pathname) throw Error('Invalid Gitea pagination link');
    page = await api.get(target);
  }
}

const gitea:VcsAdapter = {
  verify(headers,body,secret) {
    const value = header(headers,'x-gitea-signature');
    return signatureMatches(value && 'sha256='+value,body,secret);
  },
  deliveryKey(headers) {
    const key = z.string().guid().safeParse(header(headers,'x-gitea-delivery'));
    return key.success ? key.data.toLowerCase() : undefined;
  },
  parse(headers,input) {
    const event = header(headers,'x-gitea-event');
    if (!event) throw Error('Missing Gitea event header');
    if (event==='push') return push(input);
    if (event==='create' || event==='delete') {
      const value = refEvent.parse(input);
      if (value.ref_type!=='branch') return null;
      const repo = normalizeRepository(value.repository);
      return {repository:repo,pusher:null,items:[normalizeBranch(repo,value.ref,event==='delete')]};
    }
    if (!requestEvents.has(event)) return null;
    const value = requestEvent.parse(input);
    const repo = normalizeRepository(value.repository);
    return {repository:repo,pusher:null,items:[normalizeRequest(repo,value.pull_request,value.action==='deleted')]};
  },
  auth(token) { return {authorization:'token '+token}; },
  async check(api) {
    z.object({id}).parse((await api.get(apiPath(api,'/user'))).data);
  },
  async *repositories(api) {
    for await (const group of pages(api,'/user/repos',repoSchema.array())) yield group.map(normalizeRepository);
  },
  async *branches(api,repo) {
    for await (const group of pages(api,repoPath(repo)+'/branches',branch.array()))
      yield group.map(value=>normalizeBranch(repo,value.name,false,value.commit?.timestamp));
  },
  async *requests(api,repo,since) {
    const cutoff = since ? Date.parse(since) : -Infinity;
    const query = {state:'all',...(since && {sort:'recentupdate'})};
    for await (const group of pages(api,repoPath(repo)+'/pulls',request.array(),query)) {
      const processed = group.filter(value=>!value.updated_at || Date.parse(value.updated_at)>cutoff);
      yield processed.map(value=>normalizeRequest(repo,value));
      if (processed.length<group.length) return;
    }
  },
  async *ciHistory(api,repo,range) {
    try {
      for await (const {workflow_runs:runs} of pages(api,repoPath(repo)+'/actions/runs',workflowRuns,{limit:20})) {
        const records = runs.flatMap(run=>{
          const lastUpdated = [run.completed_at,run.started_at,run.created_at]
            .find(value=>value && !value.startsWith('0001-'));
          if (!lastUpdated || Date.parse(lastUpdated)<range.from.getTime()) return [];
          const status = executionStatus(run.conclusion || run.status);
          return [nativeRecordSchema.parse({commit:run.head_sha || null,record:{
            kind:'build',provider:'gitea',pipelineId:run.path || 'actions',externalId:String(run.id),
            sequence:revision(lastUpdated,status),lastUpdated,status,url:run.html_url,
            displayName:run.display_title || 'Actions #'+run.id,issueKeys:matchedKeys(run.head_branch,run.display_title),
          }})];
        });
        yield records;
        if (runs.length && !records.length) return;
      }
    } catch (error) {
      if (!(error instanceof ProviderFailure) || error.status!==404) throw error;
    }
  },
};
registerAdapter('gitea',gitea);
