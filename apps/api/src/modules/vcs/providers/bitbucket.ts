import { z } from 'zod';
import {taskcupPipeline, taskcupNumber,offsetDateTimeCheck,urlCheck} from '@taskcup/shared';
import { commitHash, environmentType, executionStatus, hashFromCommitUrl, matchedKeys, nativeRecordSchema, revision,
  type NativeRecord } from '../ci';
import {
  header, registerAdapter, signatureMatches,
  type Branch, type Commit, type Delivery, type ProviderApi, type PullRequest, type Pusher,
  type Repository, type VcsAdapter,
} from '../provider';
import { ProviderFailure } from '../provider-api';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const uuid = taskcupPipeline(z.string().regex(/^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/i).transform(value => value.toLowerCase()));
const text = z.string().nullish();
const date = z.string().check(offsetDateTimeCheck).nullish();
const htmlLinks = z.object({html:z.object({href:z.string().check(urlCheck)}).nullish()}).nullish();
const person = z.object({
  type:z.string().optional(),
  uuid:uuid.nullish(),
  display_name:text,
  nickname:text,
  username:text,
});
const repoPath = z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i)
  .refine(value => value.split('/').every(segment => segment!=='.' && segment!=='..'));
const repository = z.object({
  uuid,name:z.string(),full_name:repoPath,links:htmlLinks,
});
const hash = z.string().regex(/^[a-fA-F0-9]{40}$/);
const rawCommit = z.object({
  hash,
  message:z.string(),
  date,
  author:person.extend({raw:text,user:person.nullish()}).nullish(),
  links:htmlLinks,
});
const ref = z.object({
  type:z.string(),name:z.string().min(1),target:z.object({date,hash:hash.optional()}).nullish(),links:htmlLinks,
});
const pushEvent = z.object({
  actor:person.nullish(),
  repository,
  push:z.object({changes:z.array(z.object({
    new:ref.nullable(),old:ref.nullable(),closed:z.boolean().optional(),truncated:z.boolean().optional(),
    commits:z.array(rawCommit),
  })).min(1)}),
});
const states = ['OPEN','MERGED','DECLINED','SUPERSEDED'] as const;
const rawPullRequest = z.object({
  id:taskcupNumber().int().positive().safe(),title:z.string(),description:text,links:htmlLinks,
  source:z.object({branch:z.object({name:z.string().min(1)}).nullish()}).nullish(),
  state:z.enum(states),draft:z.boolean().nullish(),
  author:person.nullish(),reviewers:z.array(person).nullish(),updated_on:date,
});
const pullRequestEvent = z.object({repository,pullrequest:rawPullRequest});
const pullRequestEvents = new Set(['pullrequest:created','pullrequest:updated','pullrequest:fulfilled','pullrequest:rejected','pullrequest:superseded']);
const workspaces = z.object({
  workspace:z.object({slug:z.string().regex(/^[a-z0-9_-]+$/i),uuid:uuid.optional()}),
});

const statusEvent = z.object({
  repository,
  commit_status:z.object({
    type:z.literal('build'),name:z.string().nullish(),description:z.string().nullish(),key:z.string().min(1),
    state:z.string(),url:z.string().check(urlCheck).nullish(),updated_on:date,created_on:date,refname:z.string().nullish(),
    links:z.object({commit:z.object({href:z.string().check(urlCheck)})}),
  }),
});
const deployment = z.object({
  uuid,
  environment:z.object({uuid,name:z.string().min(1)}),
  state:z.object({
    name:z.string(),status:z.object({name:z.string()}).nullish(),
    start_date:date,completion_date:date,url:z.string().nullish(),
  }),
  release:z.object({
    name:text,url:text,created_on:date,
    commit:z.object({hash:commitHash.nullish(),message:text}).nullish(),
  }).nullish(),
});
const deploymentFields = [
  'next','values.uuid','values.environment.uuid','values.environment.name','values.state.name',
  'values.state.status.name','values.state.start_date','values.state.completion_date','values.state.url',
  'values.release.name','values.release.url','values.release.created_on',
  'values.release.commit.hash','values.release.commit.message',
].join(',');
const maxDeploymentPages = 5;
const deploymentPageSize = 20;
const span = z.object({name:z.string(),endTimeUnixNano:z.string().regex(/^\d{1,21}$/).optional(),
  attributes:z.array(z.object({key:z.string(),value:z.object({stringValue:z.string().optional()})})).optional()});
const traces = z.object({resourceSpans:z.array(z.object({
  scopeSpans:z.array(z.object({spans:z.array(span)})),
}))});

function commitStatus(input:unknown):Delivery {
  const event = statusEvent.parse(input);
  const value = event.commit_status;
  const sha = hashFromCommitUrl(value.links.commit.href);
  const changed = value.updated_on ?? value.created_on;
  if (!sha || !changed) throw Error('Bitbucket build requires a commit and timestamp');
  const status = executionStatus(value.state);
  return {repository:toRepository(event.repository),items:[],pusher:null,devops:[{commit:sha,record:{
    kind:'build',provider:'bitbucket',pipelineId:value.key,externalId:sha,status,
    displayName:value.name || value.key,url:value.url ?? null,lastUpdated:changed,
    sequence:revision(changed,status),issueKeys:matchedKeys(value.refname,value.description,value.name),
  }}]};
}

function toDeployment(input:unknown) {
  const parsed = deployment.safeParse(input);
  if (!parsed.success) return;
  const {uuid:externalId,state,environment,release} = parsed.data;
  const changed = state.completion_date ?? state.start_date ?? release?.created_on;
  if (!changed) return;
  const lastUpdated = new Date(changed).toISOString();
  const status = state.name==='COMPLETED' ? executionStatus(state.status?.name ?? '')
    : state.name==='UNDEPLOYED' ? 'pending' : executionStatus(state.name);
  const normalized = nativeRecordSchema.safeParse({
    commit:release?.commit?.hash,
    record:{
      kind:'deployment',provider:'bitbucket',pipelineId:'deployment',externalId,status,
      displayName:release?.name?.trim() || environment.name,url:state.url || release?.url || null,
      environment:{id:environment.uuid,name:environment.name,type:environmentType(environment.name)},
      lastUpdated,sequence:revision(lastUpdated,status),
      issueKeys:matchedKeys(release?.commit?.message,release?.name),
    },
  });
  return normalized.success ? normalized.data : undefined;
}

function pipelineTraces(input:unknown):Delivery|null {
  const event = traces.parse(input);
  let repositoryId:string|undefined;
  const records = new Map<string,NativeRecord>();
  for (const resource of event.resourceSpans) for (const scope of resource.scopeSpans) for (const entry of scope.spans) {
    if (entry.name!=='bbc.pipeline_run') continue;
    const attributes = new Map((entry.attributes ?? []).map(({key,value})=>[key,value.stringValue]));
    const repo = uuid.parse(attributes.get('pipeline.repository.uuid'));
    if (repositoryId && repo!==repositoryId) throw Error('Bitbucket pipeline event includes multiple repositories');
    repositoryId = repo;
    const pipeline = uuid.parse(attributes.get('pipeline.uuid'));
    const run = uuid.parse(attributes.get('pipeline_run.uuid'));
    const time = new Date(Number(BigInt(entry.endTimeUnixNano ?? '0')/1000000n)).toISOString();
    const status = executionStatus(attributes.get('pipeline.state.result.name') ?? '');
    const number = attributes.get('pipeline_run.run_number');
    const name = number && /^\d{1,12}$/.test(number) ? 'Pipeline #'+number : 'Bitbucket Pipeline';
    const record:NativeRecord['record'] = {
      kind:'build',provider:'bitbucket',pipelineId:pipeline,externalId:run,status,displayName:name,url:null,
      sequence:revision(time,status),lastUpdated:time,issueKeys:matchedKeys(attributes.get('pipeline.target.ref_name')),
    };
    const previous = records.get(run)?.record;
    if (!previous || previous.sequence<record.sequence) records.set(run,{record});
  }
  if (!repositoryId || !records.size) return null;
  return {repository:{externalId:repositoryId,name:repositoryId,path:repositoryId,url:null},
    knownRepository:true,pusher:null,items:[],devops:[...records.values()]};
}

const email = z.object({email:z.string().email(),is_confirmed:z.boolean(),is_primary:z.boolean()});

function personName(account:z.infer<typeof person> | null | undefined) {
  return account?.display_name ?? account?.nickname ?? account?.username ?? null;
}

function toRepository(raw:z.infer<typeof repository>):Repository {
  return {
    externalId:raw.uuid,name:raw.name,path:raw.full_name,
    url:raw.links?.html?.href ?? 'https://bitbucket.org/'+raw.full_name,
  };
}

function itemUrl(repo:Repository, section:string, value:string) {
  return repo.url ? repo.url.replace(/\/+$/,'')+'/'+section+'/'+encodeURIComponent(value) : null;
}

function toBranch(raw:z.infer<typeof ref>, repo:Repository, deleted = false):Branch {
  return {
    kind:'branch',name:raw.name,deleted,at:raw.target?.date ?? null,
    url:raw.links?.html?.href ?? itemUrl(repo,'branch',raw.name),
  };
}

function toCommit(raw:z.infer<typeof rawCommit>, repo:Repository, branch:string):Commit {
  const author = raw.author;
  const rawIdentity = /^(.*?)\s*<([^<>()\s]+)>\s*$/.exec(author?.raw ?? '');
  const authorEmail = rawIdentity?.[2] ?? null;
  return {
    kind:'commit',sha:raw.hash,message:raw.message,branch,at:raw.date ?? null,
    url:raw.links?.html?.href ?? itemUrl(repo,'commits',raw.hash),
    author:personName(author?.user) ?? personName(author) ?? (rawIdentity?.[1]?.trim() || null),
    authorEmail,authorId:author?.user?.uuid ?? null,
  };
}

function toRequest(raw:z.infer<typeof rawPullRequest>, repo:Repository):PullRequest {
  const externalId = String(raw.id);
  const statusByState:Record<typeof states[number],PullRequest['status']> = {
    OPEN:raw.draft ? 'draft' : 'open',
    MERGED:'merged',
    DECLINED:'declined',
    SUPERSEDED:'closed',
  };
  return {
    kind:'request',externalId,title:raw.title,description:raw.description ?? null,
    url:raw.links?.html?.href ?? itemUrl(repo,'pull-requests',externalId),
    sourceBranch:raw.source?.branch?.name ?? null,status:statusByState[raw.state],
    author:personName(raw.author),updatedAt:raw.updated_on ?? null,
    reviewers:[...new Set((raw.reviewers ?? []).map(personName).filter((name):name is string=>!!name))],
  };
}

function pushDelivery(input:unknown):Delivery | null {
  const raw = pushEvent.parse(input);
  const repo = toRepository(raw.repository);
  const items:Delivery['items'] = [];
  const ranges:NonNullable<Delivery['ranges']> = [];
  for (const change of raw.push.changes) {
    const current = change.new ?? change.old;
    if (!current) throw Error('Bitbucket change has no reference');
    if (current.type!=='branch') continue;
    const deleted = change.new===null || change.closed===true;
    items.push(toBranch(current,repo,deleted));
    if (deleted) continue;
    for (const commit of change.commits) items.push(toCommit(commit,repo,current.name));
    if (change.truncated) {
      if (!current.target?.hash || change.old && !change.old.target?.hash) throw Error('Bitbucket push range is missing');
      ranges.push({branch:current.name,before:change.old?.target?.hash ?? null,after:current.target.hash});
    }
  }
  if (!items.length) return null;
  const pusher = raw.actor?.type==='user' && raw.actor.uuid
    ? {id:raw.actor.uuid,login:raw.actor.nickname ?? raw.actor.username ?? null,email:null}
    : null;
  return {repository:repo,pusher,items,...(ranges.length && {ranges})};
}

function deliveryUuid(value:string | undefined) {
  if (!value) return;
  const bare = value.startsWith('{') && value.endsWith('}') ? value.slice(1,-1) : value;
  if (uuidPattern.test(bare)) return '{'+bare.toLowerCase()+'}';
}

async function* pages<T extends z.ZodTypeAny>(api:ProviderApi, path:string, schema:T, params:Record<string,string|number> = {}) {
  const page = z.object({values:z.array(schema),next:z.string().check(urlCheck).nullish()});
  let response = await api.get(path,{pagelen:100,...params});
  const fetched = new Set<string>();
  for (;;) {
    if (fetched.has(response.url.href)) throw new ProviderFailure('VCS_RESPONSE');
    fetched.add(response.url.href);
    const parsed = page.parse(response.data);
    yield parsed.values as z.output<T>[];
    if (!parsed.next) return;
    const next = new URL(parsed.next);
    if (next.origin!==api.base.origin || next.pathname!==response.url.pathname || fetched.has(next.href)) throw new ProviderFailure('VCS_RESPONSE');
    response = await api.get(next);
  }
}

function repoApiPath(repo:Repository) {
  return '/2.0/repositories/'+repoPath.parse(repo.path).split('/').map(encodeURIComponent).join('/');
}

async function pusherEmail(api:ProviderApi, pusher:Pusher) {
  try {
    // The webhook actor is provider-attested. Git author fields, including the
    // author.user derived from an email address, cannot establish its owner.
    const current = person.parse((await api.get('/2.0/user')).data);
    if (current.type!=='user' || current.uuid!==pusher.id) return null;
    for await (const values of pages(api,'/2.0/user/emails',email)) {
      const primary = values.find(value => value.is_primary && value.is_confirmed);
      if (primary) return primary.email.toLowerCase();
    }
    return null;
  } catch (error) {
    if (error instanceof ProviderFailure && error.code==='VCS_AUTH') return null;
    throw error;
  }
}

export const bitbucketAdapter:VcsAdapter = {
  auth(token) {
    const authorization = /^[^@:\s]+@[^:\s]+:.+$/.test(token)
      ? 'Basic '+Buffer.from(token).toString('base64')
      : 'Bearer '+token;
    return {authorization};
  },
  verify(headers,body,secret) {
    return signatureMatches(header(headers,'x-hub-signature'),body,secret);
  },
  deliveryKey(headers) {
    // A hook UUID identifies the subscription and can recur across deliveries.
    return deliveryUuid(header(headers,'x-request-uuid'));
  },
  parse(headers,input) {
    const event = header(headers,'x-event-key');
    if (!event || !/^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/u.test(event)) throw Error('Invalid Bitbucket event key');
    if (event==='repo:push') return pushDelivery(input);
    if (event==='repo:commit_status_created' || event==='repo:commit_status_updated') return commitStatus(input);
    if (event==='pipeline:span_created') return pipelineTraces(input);
    if (!pullRequestEvents.has(event)) return null;
    const raw = pullRequestEvent.parse(input);
    const repo = toRepository(raw.repository);
    return {repository:repo,pusher:null,items:[toRequest(raw.pullrequest,repo)]};
  },
  async check(api) {
    const result = await api.get('/2.0/user/workspaces',{pagelen:10});
    z.object({values:z.array(workspaces)}).parse(result.data);
  },
  async *repositories(api) {
    for await (const group of pages(api,'/2.0/user/workspaces',workspaces)) {
      for (const {workspace} of group) {
        for await (const values of pages(api,'/2.0/repositories/'+encodeURIComponent(workspace.slug),repository,{role:'member'}))
          yield values.map(toRepository);
      }
    }
  },
  async *branches(api,repo) {
    for await (const values of pages(api,repoApiPath(repo)+'/refs/branches',ref))
      yield values.filter(value => value.type==='branch').map(value => toBranch(value,repo));
  },
  async *requests(api,repo,since) {
    const query = new URLSearchParams();
    for (const state of states) query.append('state',state);
    for await (const values of pages(api,repoApiPath(repo)+'/pullrequests?'+query,rawPullRequest,{pagelen:20,fields:'+values.reviewers',...(since && {q:'updated_on>'+since})}))
      yield values.map(value => toRequest(value,repo));
  },
  async *deployments(api,repo) {
    let count = 0;
    try {
      for await (const page of pages(api,repoApiPath(repo)+'/deployments',z.unknown(),{
        pagelen:deploymentPageSize,fields:deploymentFields,
      })) {
        const unique = new Map<string,NativeRecord>();
        for (const input of page.slice(0,deploymentPageSize)) {
          const record = toDeployment(input);
          if (!record) continue;
          const {externalId,sequence} = record.record;
          if ((unique.get(externalId)?.record.sequence ?? -1)<sequence) unique.set(externalId,record);
        }
        if (unique.size) yield [...unique.values()];
        if (++count>=maxDeploymentPages) return;
      }
    } catch (error) {
      // Deployments use a separate Pipelines scope, and some repositories
      // have no Pipelines service. Keep their Git data synchronized.
      if (error instanceof ProviderFailure && (error.code==='VCS_AUTH' || error.status===404)) return;
      throw error;
    }
  },
  pusherEmail,
  async *commits(api,repo,range) {
    for await (const values of pages(api,repoApiPath(repo)+'/commits',rawCommit,{
      pagelen:20,include:range.after,...(range.before && {exclude:range.before}),
    })) yield values.map(value => toCommit(value,repo,range.branch));
  },
};
registerAdapter('bitbucket',bitbucketAdapter);
