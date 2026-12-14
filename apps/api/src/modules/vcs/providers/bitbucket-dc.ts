import { z } from 'zod';
import {taskcupPipeline, taskcupNumber,urlCheck} from '@taskcup/shared';
import { commitHash, executionStatus, matchedKeys, nativeRecordSchema, revision } from '../ci';
import {
  header, registerAdapter, signatureMatches, type ApiQuery, type Branch, type Commit,
  type CommitRange, type Delivery, type ProviderApi, type PullRequest, type Repository, type VcsAdapter,
} from '../provider';
import { ProviderFailure } from '../provider-api';

const id = taskcupNumber().int().positive().safe();
const timestamp = taskcupPipeline(taskcupNumber().int().nonnegative().max(253402300799999).transform(value=>new Date(value).toISOString()));
const segment = z.string().regex(/^[~a-z0-9_.-]+$/i).refine(value=>value!=='.' && value!=='..');
const links = z.object({self:z.array(z.object({href:z.string().check(urlCheck)}).nullable()).nullish()}).nullish();
const rawRepository = z.object({
  id,name:z.string().min(1),slug:segment,project:z.object({key:segment}),links,
});
const person = z.object({name:z.string().nullish(),displayName:z.string().nullish()}).nullish();
const participant = z.object({user:person});
const rawCommit = z.object({id:commitHash,message:z.string(),author:person,authorTimestamp:timestamp.nullish()});
const refName = z.string().min(1).max(1024);
const branchSchema = z.object({id:z.string(),displayId:refName});
const change = z.object({
  ref:branchSchema.extend({type:z.string()}),fromHash:commitHash,toHash:commitHash,type:z.enum(['ADD','UPDATE','DELETE']),
});
const pushSchema = z.object({
  eventKey:z.literal('repo:refs_changed'),repository:rawRepository,
  changes:z.array(change).max(100),commits:z.array(rawCommit).max(4000).nullish(),toCommit:rawCommit.nullish(),
});
const rawRequest = z.object({
  id,title:z.string(),description:z.string().nullish(),state:z.enum(['OPEN','MERGED','DECLINED']),draft:z.boolean().nullish(),
  updatedDate:timestamp.nullish(),fromRef:z.object({displayId:refName}).nullish(),
  toRef:z.object({repository:rawRepository}),links,author:participant.nullish(),reviewers:z.array(participant).max(200).nullish(),
});
const requestEvent = z.object({eventKey:z.string(),pullRequest:rawRequest});
const buildStatus = z.object({
  key:z.string().min(1),name:z.string().nullish(),state:z.string(),url:z.string().nullish(),ref:z.string().nullish(),
  description:z.string().nullish(),createdDate:timestamp,updatedDate:timestamp.nullish(),
  projectKey:z.string().nullish(),repositorySlug:z.string().nullish(),
});
const requestEvents = new Set(['pr:opened','pr:reopened','pr:modified','pr:merged','pr:declined','pr:deleted',
  'pr:from_ref_updated','pr:to_ref_updated','pr:reviewer:updated']);

function configuredRoot(value:string) {
  return value.replace(/\/rest\/api\/(?:latest|1\.0)\/?$/i,'').replace(/\/+$/,'');
}

function normalizeRepository(raw:z.infer<typeof rawRepository>, publicUrl:string|undefined):Repository {
  const {key} = raw.project;
  const path = key+'/'+raw.slug;
  const relative = key.startsWith('~') ? 'users/'+encodeURIComponent(key.slice(1)) : 'projects/'+encodeURIComponent(key);
  const url = raw.links?.self?.find(value=>value)?.href ??
    (publicUrl ? configuredRoot(publicUrl)+'/'+relative+'/repos/'+encodeURIComponent(raw.slug) : null);
  return {externalId:String(raw.id),name:raw.name,path,url};
}

function itemUrl(repo:Repository,path:string) {
  return repo.url ? repo.url.replace(/\/+$/,'')+'/'+path : null;
}

function branch(repo:Repository,ref:z.infer<typeof branchSchema>,deleted=false):Branch {
  const branchUrl = itemUrl(repo,'browse');
  return {kind:'branch',name:ref.displayId,deleted,
    url:branchUrl ? branchUrl+'?'+new URLSearchParams({at:ref.id}) : null};
}

function display(user:z.infer<typeof person>) {
  return user?.displayName || user?.name || null;
}

function commit(repo:Repository,entry:z.infer<typeof rawCommit>,branchName:string|null):Commit {
  return {kind:'commit',sha:entry.id,message:entry.message,url:itemUrl(repo,'commits/'+entry.id),
    author:display(entry.author),authorEmail:null,at:entry.authorTimestamp ?? null,branch:branchName};
}

function request(repo:Repository,entry:z.infer<typeof rawRequest>,deleted=false):PullRequest {
  const status = entry.state==='MERGED' ? 'merged' : deleted || entry.state==='DECLINED' ? 'declined' : entry.draft ? 'draft' : 'open';
  return {kind:'request',externalId:String(entry.id),title:entry.title,description:entry.description ?? null,
    status,sourceBranch:entry.fromRef?.displayId ?? null,updatedAt:entry.updatedDate ?? null,
    url:entry.links?.self?.find(value=>value)?.href ?? itemUrl(repo,'pull-requests/'+entry.id),
    author:display(entry.author?.user),reviewers:(entry.reviewers ?? []).flatMap(person=>{
      const name = display(person.user);
      return name ? [name] : [];
    })};
}

function push(input:unknown,publicUrl?:string):Delivery|null {
  const payload = pushSchema.parse(input);
  const repo = normalizeRepository(payload.repository,publicUrl);
  const updates = payload.changes.filter(({ref})=>ref.type==='BRANCH' && ref.id.startsWith('refs/heads/'));
  if (!updates.length) return null;
  const items:Delivery['items'] = updates.map(update=>branch(repo,update.ref,update.type==='DELETE'));
  const live = updates.filter(update=>update.type!=='DELETE');
  const commits = payload.commits ?? (payload.toCommit ? [payload.toCommit] : []);
  if (live.length) for (const entry of commits) {
    const matches = live.filter(update=>update.toHash===entry.id);
    const refs = matches.length ? matches : live.length===1 ? live : [];
    if (refs.length) items.push(...refs.map(update=>commit(repo,entry,update.ref.displayId)));
    else items.push(commit(repo,entry,null));
  }
  const ranges:CommitRange[] = commits.length>=5 || !payload.commits ? live.filter(update=>!/^0+$/.test(update.fromHash))
    .map(update=>({branch:update.ref.displayId,before:update.fromHash,after:update.toHash})) : [];
  return {repository:repo,items,pusher:null,...(ranges.length && {ranges})};
}

function apiPath(api:ProviderApi,path:string) {
  return /\/rest\/api\/(?:latest|1\.0)\/?$/i.test(api.base.pathname) ? path : '/rest/api/latest'+path;
}

function repoPath(repo:Repository) {
  const [project,name] = repo.path.split('/').map(value=>encodeURIComponent(segment.parse(value)));
  if (!project || !name) throw Error('Bitbucket Data Center repository path invalid');
  return '/projects/'+project+'/repos/'+name;
}

async function* pages<T extends z.ZodTypeAny>(api:ProviderApi,path:string,schema:T,query:ApiQuery = {}) {
  const pageSchema = z.object({values:z.array(schema),isLastPage:z.boolean(),
    nextPageStart:taskcupNumber().int().nonnegative().safe().nullish()});
  let start = 0;
  for (;;) {
    const response = await api.get(path,{start,limit:50,...query});
    const page = pageSchema.parse(response.data);
    yield page.values as z.output<T>[];
    if (page.isLastPage) return;
    if (page.nextPageStart==null || page.nextPageStart<=start) throw Error('Bitbucket Data Center repeated a page');
    start = page.nextPageStart;
  }
}

const bitbucketDc:VcsAdapter = {
  verify(headers,body,secret) {
    return signatureMatches(header(headers,'x-hub-signature'),body,secret);
  },
  deliveryKey(headers) {
    const key = z.string().guid().safeParse(header(headers,'x-request-id'));
    return key.success ? key.data.toLowerCase() : undefined;
  },
  parse(headers,input,publicUrl) {
    const event = header(headers,'x-event-key');
    if (!event) throw Error('Bitbucket Data Center event header missing');
    if (event==='repo:refs_changed') return push(input,publicUrl);
    if (!requestEvents.has(event)) return null;
    const payload = requestEvent.parse(input);
    if (payload.eventKey!==event) throw Error('Bitbucket Data Center event key mismatch');
    const repo = normalizeRepository(payload.pullRequest.toRef.repository,publicUrl);
    return {repository:repo,items:[request(repo,payload.pullRequest,event==='pr:deleted')],pusher:null};
  },
  auth(token) { return {authorization:'Bearer '+token}; },
  async check(api) {
    z.object({values:z.array(rawRepository)}).parse((await api.get(apiPath(api,'/repos'),{limit:1})).data);
  },
  async *repositories(api) {
    for await (const group of pages(api,apiPath(api,'/repos'),rawRepository))
      yield group.map(value=>normalizeRepository(value,api.base.href));
  },
  async *branches(api,repo) {
    for await (const group of pages(api,apiPath(api,repoPath(repo)+'/branches'),branchSchema))
      yield group.filter(ref=>ref.id.startsWith('refs/heads/')).map(ref=>branch(repo,ref));
  },
  async *requests(api,repo,since) {
    const cutoff = since ? Date.parse(since) : -Infinity;
    for await (const group of pages(api,apiPath(api,repoPath(repo)+'/pull-requests'),rawRequest,{state:'ALL',order:'NEWEST'})) {
      yield group.filter(entry=>!entry.updatedDate || Date.parse(entry.updatedDate)>cutoff).map(entry=>request(repo,entry));
    }
  },
  async *commits(api,repo,range) {
    for await (const group of pages(api,apiPath(api,repoPath(repo)+'/commits'),rawCommit,{
      until:range.after,...(range.before && {since:range.before}),
    })) yield group.map(entry=>commit(repo,entry,range.branch));
  },
  async *ciHistory(api,repo,range) {
    for await (const commits of range.commits) for (const sha of commits) {
      try {
        for await (const group of pages(api,'/rest/build-status/latest/commits/'+commitHash.parse(sha),buildStatus)) {
          yield group.flatMap(build=>{
            const lastUpdated = build.updatedDate ?? build.createdDate;
            const source = build.projectKey && build.repositorySlug && build.projectKey+'/'+build.repositorySlug;
            if (Date.parse(lastUpdated)<range.from.getTime() || source && source.toLowerCase()!==repo.path.toLowerCase()) return [];
            const status = executionStatus(build.state);
            return [nativeRecordSchema.parse({commit:sha,record:{
              kind:'build',provider:'bitbucket',pipelineId:build.key,externalId:sha,status,lastUpdated,
              sequence:revision(lastUpdated,status),displayName:build.name || build.key,url:build.url,
              issueKeys:matchedKeys(build.ref,build.description,build.name),
            }})];
          });
        }
      } catch (error) {
        if (!(error instanceof ProviderFailure) || error.status!==404) throw error;
      }
    }
  },
};
registerAdapter('bitbucket-dc',bitbucketDc);
