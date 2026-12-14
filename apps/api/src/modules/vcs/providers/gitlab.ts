import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import {taskcupPipeline, taskcupNumber,offsetDateTimeCheck,urlCheck} from '@taskcup/shared';
import { commitHash, environmentType, executionStatus, hashFromCommitUrl, matchedKeys, revision } from '../ci';
import {
  header, registerAdapter, tokenMatches,
  type ApiPage, type ApiQuery, type Branch, type Commit, type Delivery, type ProviderApi,
  type PullRequest, type Repository, type VcsAdapter,
} from '../provider';
import { ProviderFailure } from '../provider-api';

const positiveId = taskcupNumber().int().safe().positive();
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
const name = z.string().min(1);
const mail = z.string().max(254).email();
const eventUuid = z.string().guid().toLowerCase();
const webUrl = z.string().check(urlCheck).refine(value => /^https?:\/\//i.test(value));
const date = taskcupPipeline(taskcupPipeline(taskcupPipeline(z.string().transform(value => value.replace(
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) (UTC|[+-]\d{2}:?\d{2})$/,
  (_,day:string,time:string,zone:string)=>day+'T'+time+(zone==='UTC' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/,'$1:$2')),
))).pipe(z.string().check(offsetDateTimeCheck)))
  .transform(value => new Date(value).toISOString()))
  .nullish();

const projectSchema = z.object({
  id:positiveId,
  name,
  path_with_namespace:name,
  web_url:webUrl,
});
const pipelineEvent = z.object({
  object_kind:z.literal('pipeline'),project:projectSchema,
  object_attributes:z.object({
    id:positiveId,name:z.string().nullish(),ref:z.string().nullish(),sha:commitHash.nullish(),
    status:z.string(),created_at:date,updated_at:date,finished_at:date,url:webUrl.nullish(),
  }),
  commit:z.object({message:z.string().nullish(),title:z.string().nullish()}).nullish(),
  merge_request:z.object({title:z.string().nullish(),source_branch:z.string().nullish()}).nullish(),
  builds:z.array(z.object({created_at:date,started_at:date,finished_at:date})).max(4096).nullish(),
});
const deploymentEvent = z.object({
  object_kind:z.literal('deployment'),project:projectSchema,
  deployment_id:positiveId,deployable_url:webUrl.nullish(),status:z.string(),status_changed_at:date,
  environment:name,environment_slug:z.string().nullish(),environment_tier:z.string().nullish(),
  commit_title:z.string().nullish(),commit_url:webUrl.nullish(),
});
const pushProjectSchema = z.object({project_id:positiveId,project:projectSchema});
const commitSchema = z.object({
  id:sha,
  message:z.string(),
  timestamp:date,
  url:webUrl,
  author:z.object({name:z.string().nullish(),email:z.string().nullish(),username:z.string().nullish()}).nullish(),
});
const pushSchema = pushProjectSchema.extend({
  object_kind:z.literal('push'),
  ref:name,
  after:sha,
  before:sha.optional(),
  total_commits_count:taskcupNumber().int().nonnegative().safe().optional(),
  user_id:taskcupNumber().int().safe().nonnegative().nullish(),
  user_username:z.string().nullish(),
  user_email:z.string().nullish(),
  commits:z.array(commitSchema).max(4095),
});
const tagSchema = pushProjectSchema.extend({
  object_kind:z.literal('tag_push'),
  ref:z.string().regex(/^refs\/tags\/.+$/),
});
const person = z.object({name:z.string().nullish(),username:z.string().nullish()});
const requestFields = z.object({
  iid:positiveId,
  title:name,
  description:z.string().nullish(),
  source_branch:z.string().nullish(),
  state:z.enum(['opened','closed','merged','locked']),
  draft:z.boolean().nullish(),
  work_in_progress:z.boolean().nullish(),
  updated_at:date,
});
const reviewers = z.array(person).max(200).nullish();
const mergeEventSchema = z.object({
  object_kind:z.literal('merge_request'),
  project:projectSchema,
  user:person.extend({id:positiveId.nullish()}).nullish(),
  reviewers,
  object_attributes:requestFields.extend({
    url:webUrl,
    target_project_id:positiveId.nullish(),
    author_id:positiveId.nullish(),
  }),
});
const requestApiSchema = requestFields.extend({
  web_url:webUrl,
  author:person.nullish(),
  reviewers,
});
const branchApiSchema = z.object({
  name,
  web_url:webUrl,
  commit:z.object({committed_date:date}).nullish(),
});
const pusherApiSchema = z.object({
  id:positiveId,
  state:z.string(),
  bot:z.boolean().nullish(),
  locked:z.boolean().nullish(),
  public_email:z.string().nullish(),
  email:z.string().nullish(),
  username:z.string().nullish(),
});

function repo(project:z.infer<typeof projectSchema>):Repository {
  return {externalId:String(project.id),name:project.name,path:project.path_with_namespace,url:project.web_url};
}
function pipeline(input:unknown):Delivery {
  const payload = pipelineEvent.parse(input);
  const data = payload.object_attributes;
  const changed = [data.created_at,data.updated_at,data.finished_at,
    ...(payload.builds ?? []).flatMap(job=>[job.created_at,job.started_at,job.finished_at])]
    .filter((value):value is string=>!!value).sort().at(-1);
  if (!changed) throw Error('GitLab pipeline timestamp missing');
  const status = executionStatus(data.status);
  return {repository:repo(payload.project),items:[],pusher:null,devops:[{commit:data.sha,record:{
    kind:'build',provider:'gitlab',pipelineId:'pipeline',externalId:String(data.id),status,
    displayName:data.name || 'Pipeline #'+data.id,url:data.url ?? null,
    sequence:revision(changed,status),lastUpdated:changed,
    issueKeys:matchedKeys(data.ref,payload.commit?.message,payload.commit?.title,
      payload.merge_request?.title,payload.merge_request?.source_branch),
  }}]};
}

function deployment(input:unknown):Delivery|null {
  const data = deploymentEvent.parse(input);
  if (data.status==='approved' || data.status==='rejected') return null;
  const changed = data.status_changed_at;
  if (!changed) throw Error('GitLab deployment timestamp missing');
  const status = executionStatus(data.status);
  const name = data.environment;
  return {repository:repo(data.project),items:[],pusher:null,devops:[{commit:hashFromCommitUrl(data.commit_url),record:{
    kind:'deployment',provider:'gitlab',pipelineId:'deployment',externalId:String(data.deployment_id),status,
    displayName:name,url:data.deployable_url ?? null,sequence:revision(changed,status),lastUpdated:changed,
    environment:{id:data.environment_slug || name,name,type:environmentType(data.environment_tier ?? name)},
    issueKeys:matchedKeys(data.commit_title),
  }}]};
}

function checkedProject(payload:z.infer<typeof pushProjectSchema>) {
  if (payload.project_id!==payload.project.id) throw Error('GitLab project mismatch');
  return repo(payload.project);
}
function usableEmail(value:string | null | undefined) {
  const result = mail.safeParse(value);
  return result.success ? result.data.toLowerCase() : null;
}
function display(account:z.infer<typeof person> | null | undefined) {
  return account?.name || account?.username || null;
}
function branchURL(repository:Repository, branch:string) {
  if (!repository.url) return null;
  const url = new URL(repository.url);
  url.pathname = url.pathname.replace(/\/+$/,'')+'/-/tree/'+encodeURIComponent(branch);
  url.search = '';
  url.hash = '';
  return url.href;
}
function push(input:unknown):Delivery | null {
  const payload = pushSchema.parse(input);
  const repository = checkedProject(payload);
  if (!payload.ref.startsWith('refs/heads/')) return null;
  const branch = payload.ref.slice('refs/heads/'.length);
  if (!branch) throw Error('Invalid GitLab branch ref');
  const deleted = /^0+$/.test(payload.after);
  const items:Delivery['items'] = [{
    kind:'branch',name:branch,url:branchURL(repository,branch),deleted,
  }];
  if (!deleted) {
    for (const commit of payload.commits) items.push({
      kind:'commit',sha:commit.id,message:commit.message,url:commit.url,
      author:commit.author?.name ?? null,authorEmail:usableEmail(commit.author?.email),
      ...(commit.author?.username ? {authorId:commit.author.username} : {}),
      at:commit.timestamp ?? null,branch,
    });
  }
  const pusher = payload.user_id ? {
    id:String(payload.user_id),login:payload.user_username ?? null,email:usableEmail(payload.user_email),
  } : null;
  const count = payload.total_commits_count ?? 0;
  const before = payload.before;
  const truncated = !deleted && count>payload.commits.length;
  if (truncated && !before) throw Error('GitLab push range is missing');
  const ranges = truncated && before
    ? [{branch,before:/^0+$/.test(before) ? null : before,after:payload.after,count}] : undefined;
  return {repository,pusher,items,...(ranges && {ranges})};
}

function request(
  data:z.infer<typeof requestFields>,
  url:string,
  author:z.infer<typeof person> | null | undefined,
  identities:z.infer<typeof reviewers>,
):PullRequest {
  let status:PullRequest['status'] = (data.draft ?? data.work_in_progress) ? 'draft' : 'open';
  if (data.state==='merged' || data.state==='closed') status = data.state;
  return {
    kind:'request',externalId:String(data.iid),title:data.title,description:data.description ?? null,url,
    sourceBranch:data.source_branch ?? null,status,author:display(author),
    reviewers:(identities ?? []).flatMap(person => {
      const name = display(person);
      return name ? [name] : [];
    }),
    updatedAt:data.updated_at ?? null,
  };
}
function merge(input:unknown):Delivery {
  const data = mergeEventSchema.parse(input);
  const {object_attributes:mr,project,user} = data;
  if (mr.target_project_id!=null && mr.target_project_id!==project.id) throw Error('GitLab project mismatch');
  return {
    repository:repo(project),pusher:null,
    items:[request(mr,mr.url,user?.id!=null && user.id===mr.author_id ? user : null,data.reviewers)],
  };
}

function nextPage(page:ApiPage) {
  const links = header(page.headers,'link') ?? '';
  for (const [,location,params] of links.matchAll(/<([^>]+)>\s*([^,]*)/g)) {
    if (!/(?:^|;)\s*rel\s*=\s*(?:"next"|next)(?=\s*(?:;|$))/i.test(params!)) continue;
    const next = new URL(location!,page.url);
    if (next.origin!==page.url.origin || next.pathname!==page.url.pathname || next.username || next.password || next.hash)
      throw Error('Invalid GitLab pagination link');
    return next;
  }
  const ordinal = header(page.headers,'x-next-page');
  if (!ordinal) return undefined;
  const current = Number(page.url.searchParams.get('page') ?? '1');
  if (!/^[1-9][0-9]*$/.test(ordinal) || !Number.isSafeInteger(Number(ordinal)) || Number(ordinal)<=current)
    throw Error('Invalid GitLab next page');
  const next = new URL(page.url);
  next.searchParams.set('page',ordinal);
  return next;
}
async function* pages<T>(api:ProviderApi,path:string,list:z.ZodType<T[]>,query:ApiQuery = {}) {
  const seen = new Set<string>();
  let page = await api.get(path,{per_page:50,...query});
  for (;;) {
    if (seen.has(page.url.href)) throw Error('Repeated GitLab pagination link');
    seen.add(page.url.href);
    yield list.parse(page.data);
    const next = nextPage(page);
    if (!next) break;
    if (seen.has(next.href)) throw Error('Repeated GitLab pagination link');
    page = await api.get(next);
  }
}
function projectPath(id:string) {
  return '/api/v4/projects/'+encodeURIComponent(id);
}
const apiCommit = z.object({
  id:sha,message:z.string(),author_name:z.string().nullish(),author_email:z.string().nullish(),created_at:date,
  web_url:webUrl.nullish(),
});
function comparedCommit(raw:z.infer<typeof apiCommit>,repository:Repository,branch:string):Commit {
  return {kind:'commit',sha:raw.id,message:raw.message,branch,at:raw.created_at ?? null,
    author:raw.author_name ?? null,authorEmail:usableEmail(raw.author_email),
    url:raw.web_url ?? (repository.url ? repository.url.replace(/\/+$/,'')+'/-/commit/'+raw.id : null)};
}

export const gitlabAdapter:VcsAdapter = {
  verify: (headers, _body, secret) => tokenMatches(header(headers,'x-gitlab-token'),secret),
  deliveryKey(headers) {
    const result = eventUuid.safeParse(header(headers,'x-gitlab-event-uuid'));
    return result.success ? result.data : undefined;
  },
  parse(headers:IncomingHttpHeaders,input:unknown) {
    switch (header(headers,'x-gitlab-event')) {
      case 'Push Hook': return push(input);
      case 'Pipeline Hook': return pipeline(input);
      case 'Deployment Hook': return deployment(input);
      case 'Merge Request Hook': return merge(input);
      case 'Tag Push Hook':
        checkedProject(tagSchema.parse(input));
        return null;
      default: throw Error('Unsupported GitLab webhook type');
    }
  },
  auth: token => ({'private-token':token}),
  async check(api) {
    z.object({id:positiveId}).parse((await api.get('/api/v4/user')).data);
    const summary = z.object({id:positiveId});
    const first = z.array(summary).parse(
      (await api.get('/api/v4/projects',{membership:'true',per_page:1})).data,
    )[0]?.id.toString();
    if (!first) return;
    try {
      const project = summary.extend({web_url:webUrl}).parse((await api.get(projectPath(first))).data);
      if (String(project.id)!==first) throw new ProviderFailure('VCS_RESPONSE');
      const url = new URL(project.web_url);
      if (url.username || url.password) throw new ProviderFailure('VCS_RESPONSE');
      return url.origin;
    } catch (error) {
      // An incoming webhook can register a project outside the token's scope.
      if (error instanceof ProviderFailure && error.status===404) return;
      throw error;
    }
  },
  async *repositories(api) {
    for await (const projects of pages(api,'/api/v4/projects',z.array(projectSchema),{
      membership:'true',pagination:'keyset',order_by:'id',sort:'asc',
    })) yield projects.map(repo);
  },
  async *branches(api,repository) {
    for await (const branches of pages(api,projectPath(repository.externalId)+'/repository/branches',z.array(branchApiSchema))) {
      yield branches.map(branch => ({
        kind:'branch',name:branch.name,url:branch.web_url,deleted:false,at:branch.commit?.committed_date ?? null,
      } satisfies Branch));
    }
  },
  async *requests(api,repository,since) {
    for await (const requests of pages(api,projectPath(repository.externalId)+'/merge_requests',z.array(requestApiSchema),{
      state:'all',scope:'all',...(since && {updated_after:since}),
    })) yield requests.map(mr => request(mr,mr.web_url,mr.author,mr.reviewers));
  },
  async *commits(api,repository,range) {
    const path = projectPath(repository.externalId)+'/repository/commits';
    const revision = range.before ? range.before+'..'+range.after : range.after;
    // A new ref has no previous tree. GitLab reports the number of pushed commits.
    let remaining = range.before ? Infinity : range.count ?? 0;
    for await (const page of pages(api,path,z.array(apiCommit),{ref_name:revision,per_page:20})) {
      yield page.slice(0,remaining).map(commit=>comparedCommit(commit,repository,range.branch));
      remaining -= page.length;
      if (remaining<=0) return;
    }
  },
  async pusherEmail(api,pusher) {
    if (!/^[1-9][0-9]*$/.test(pusher.id)) return null;
    let profile;
    try {
      profile = pusherApiSchema.parse((await api.get('/api/v4/users/'+encodeURIComponent(pusher.id))).data);
    } catch (error) {
      if (error instanceof ProviderFailure && (error.code==='VCS_AUTH' || error.status===404)) return null;
      throw error;
    }
    if (String(profile.id)!==pusher.id || profile.state!=='active' || profile.bot || profile.locked ||
      profile.username && pusher.login && profile.username!==pusher.login) return null;
    return usableEmail(profile.email) ?? usableEmail(profile.public_email);
  },
};
registerAdapter('gitlab',gitlabAdapter);
