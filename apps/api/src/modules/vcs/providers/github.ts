import { z } from 'zod';
import {taskcupUnion,taskcupNumber,offsetDateTimeCheck,urlCheck} from '@taskcup/shared';
import { commitHash, environmentType, executionStatus, matchedKeys, nativeRecordSchema, revision, type NativeRecord } from '../ci';
import { header, registerAdapter, signatureMatches, type ApiQuery, type Branch, type Delivery,
  type CiHistoryRange, type ProviderApi, type PullRequest, type Repository, type VcsAdapter } from '../provider';
import { ProviderFailure } from '../provider-api';

const id = taskcupNumber().int().positive().safe();
const date = z.string().check(offsetDateTimeCheck);
const repositoryShape = z.object({
  id,
  name:z.string().min(1),
  full_name:z.string().regex(/^[\w.-]+\/[\w.-]+$/).refine(path => path.split('/').every(part => part!=='.' && part!=='..')),
  html_url:z.string().min(1),
});
const user = z.object({id,login:z.string().min(1)});
const login = z.object({login:z.string().min(1)}).nullish();
const team = z.object({name:z.string().min(1)}).nullish();
const commit = z.object({
  id:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  message:z.string(),
  url:z.string().min(1),
  timestamp:date,
  author:z.object({name:z.string().nullish(),email:z.string().nullish(),username:z.string().nullish()}).nullish(),
});
const push = z.object({
  ref:z.string().min(1),
  deleted:z.boolean(),
  repository:repositoryShape,
  sender:user.nullish(),
  pusher:z.object({email:z.string().nullish()}).nullish(),
  commits:z.array(commit).max(2048),
});
const ref = z.object({
  repository:repositoryShape,
  ref_type:z.enum(['branch','tag']),
  ref:z.string().min(1),
});
const pullShape = z.object({
  id,
  html_url:z.string().min(1),
  title:z.string(),
  body:z.string().nullable(),
  state:z.enum(['open','closed']),
  draft:z.boolean().optional(),
  merged:z.boolean().optional(),
  merged_at:date.nullish(),
  updated_at:date,
  head:z.object({ref:z.string()}).nullable(),
  user:login,
  requested_reviewers:z.array(login).nullish(),
  requested_teams:z.array(team).nullish(),
});
const pullWebhook = z.object({action:z.string().min(1),repository:repositoryShape,pull_request:pullShape});
const branchShape = z.object({name:z.string().min(1)});
const workflowShape = z.object({
  id,workflow_id:id,name:z.string().nullish(),display_title:z.string().nullish(),
  head_branch:z.string().nullish(),head_sha:commitHash.nullish(),
  head_commit:z.object({message:z.string().nullish()}).nullish(),
  status:z.string(),conclusion:z.string().nullish(),html_url:z.string(),updated_at:date,
  pull_requests:z.array(z.object({head:z.object({ref:z.string().nullish()}).nullish()})).nullish(),
});
const workflowEvent = z.object({repository:repositoryShape,workflow_run:workflowShape});
const workflowList = z.object({total_count:taskcupNumber().int().nonnegative(),workflow_runs:z.array(workflowShape.extend({created_at:date}))});
const deploymentDetails = z.object({
  id,sha:commitHash,ref:z.string(),task:z.string().min(1),environment:z.string().min(1),
  production_environment:z.boolean().nullish(),
});
const deploymentTime = deploymentDetails.extend({created_at:date});
const deploymentCreatedEvent = z.object({
  repository:repositoryShape,deployment:deploymentTime,
});
const deploymentChange = z.object({
  id,state:z.string(),environment:z.string().nullish(),
  created_at:date,updated_at:date.nullish(),log_url:z.string().nullish(),
});
const deploymentEvent = z.object({
  repository:repositoryShape,deployment:deploymentDetails,
  deployment_status:deploymentChange,
});
const codeScanningEvent = z.object({
  repository:repositoryShape,ref:z.string().nullish(),commit_oid:taskcupUnion([commitHash,z.literal('')]).nullish(),
  alert:z.object({
    number:id,state:z.string(),html_url:z.string().check(urlCheck),created_at:date,updated_at:date.nullish(),
    dismissed_at:date.nullish(),fixed_at:date.nullish(),
    rule:z.object({name:z.string().min(1),security_severity_level:z.string().nullish()}),
    most_recent_instance:z.object({ref:z.string().nullish(),commit_sha:commitHash.nullish()}).nullish(),
  }),
});
const dependabotEvent = z.object({
  repository:repositoryShape,
  alert:z.object({
    number:id,state:z.string(),html_url:z.string().check(urlCheck),created_at:date,updated_at:date.nullish(),
    dismissed_at:date.nullish(),fixed_at:date.nullish(),
    security_advisory:z.object({summary:z.string().min(1),severity:z.string()}),
    security_vulnerability:z.object({severity:z.string()}).nullish(),
  }),
});

function delivery(repositoryValue:z.infer<typeof repositoryShape>, record:NativeRecord):Delivery {
  return {repository:repository(repositoryValue),pusher:null,items:[],devops:[record]};
}

function buildRecord(run:z.output<typeof workflowShape>):NativeRecord {
  const status = executionStatus(run.conclusion ?? run.status);
  return {commit:run.head_sha,record:{
    kind:'build',provider:'github',pipelineId:String(run.workflow_id),externalId:String(run.id),status,
    sequence:revision(run.updated_at,status),lastUpdated:run.updated_at,
    displayName:run.name || run.display_title || 'GitHub Actions #'+run.id,url:run.html_url,
    issueKeys:matchedKeys(run.head_branch,run.head_commit?.message,run.display_title,
      ...(run.pull_requests ?? []).map(pr=>pr.head?.ref)),
  }};
}

function pendingDeployment(deployment:z.output<typeof deploymentTime>):NativeRecord {
  const name = deployment.environment;
  const type = deployment.production_environment ? 'production' : environmentType(name);
  return {commit:deployment.sha,record:{
    kind:'deployment',provider:'github',pipelineId:deployment.task,externalId:String(deployment.id),sequence:0,
    lastUpdated:deployment.created_at,displayName:name,status:'pending',
    environment:{id:name,name,type},url:null,issueKeys:matchedKeys(deployment.ref),
  }};
}

function deploymentRecord(deploy:z.output<typeof deploymentDetails>,change:z.output<typeof deploymentChange>):NativeRecord|null {
  if (change.state==='inactive') return null;
  const name = change.environment || deploy.environment;
  const type = deploy.production_environment ? 'production' : environmentType(name);
  return {commit:deploy.sha,record:{
    kind:'deployment',provider:'github',pipelineId:deploy.task,externalId:String(deploy.id),sequence:change.id,
    lastUpdated:change.updated_at ?? change.created_at,displayName:name,
    status:executionStatus(change.state),environment:{id:name,name,type},url:change.log_url || null,
    issueKeys:matchedKeys(deploy.ref),
  }};
}

function severity(value:string|null|undefined) {
  switch (value) {
    case 'low': case 'medium': case 'high': case 'critical': return value;
    default: return 'unknown';
  }
}

function vulnerabilityState(state:string) {
  if (state==='dismissed' || state==='auto_dismissed') return 'dismissed';
  return state==='fixed' ? 'resolved' : 'open';
}

function vulnerabilityRevision(lastUpdated:string,state:ReturnType<typeof vulnerabilityState>) {
  return revision(lastUpdated,state==='open' ? 'pending' : state==='resolved' ? 'successful' : 'cancelled');
}

function codeScanning(input:unknown) {
  const {alert,...payload} = codeScanningEvent.parse(input);
  const status = vulnerabilityState(alert.state);
  const lastUpdated = alert.updated_at ?? alert.fixed_at ?? alert.dismissed_at ?? alert.created_at;
  return delivery(payload.repository,{commit:payload.commit_oid || alert.most_recent_instance?.commit_sha,record:{
    kind:'vulnerability',provider:'github',pipelineId:'code-scanning',externalId:String(alert.number),
    sequence:vulnerabilityRevision(lastUpdated,status),lastUpdated,displayName:alert.rule.name,url:alert.html_url,
    severity:severity(alert.rule.security_severity_level),status,
    issueKeys:matchedKeys(payload.ref,alert.most_recent_instance?.ref),
  }});
}

function dependabot(input:unknown) {
  const {alert,...payload} = dependabotEvent.parse(input);
  const status = vulnerabilityState(alert.state);
  const lastUpdated = alert.updated_at ?? alert.fixed_at ?? alert.dismissed_at ?? alert.created_at;
  return delivery(payload.repository,{record:{
    kind:'vulnerability',provider:'github',pipelineId:'dependabot',externalId:String(alert.number),
    sequence:vulnerabilityRevision(lastUpdated,status),lastUpdated,displayName:alert.security_advisory.summary,url:alert.html_url,
    severity:severity(alert.security_vulnerability?.severity ?? alert.security_advisory.severity),status,issueKeys:[],
  }});
}


const emailShape = z.object({email:z.string().email().max(254),primary:z.boolean(),verified:z.boolean()});

function repository(value:z.infer<typeof repositoryShape>):Repository {
  return {externalId:String(value.id),name:value.name,path:value.full_name,url:value.html_url};
}

function branch(repo:Repository,name:string,deleted = false):Branch {
  const path = name.split('/').map(encodeURIComponent).join('/');
  return {kind:'branch',name,deleted,url:repo.url ? repo.url.replace(/\/$/,'')+'/tree/'+path : null};
}

function pull(value:z.infer<typeof pullShape>):PullRequest {
  const status = value.state==='closed'
    ? value.merged || value.merged_at ? 'merged' : 'closed'
    : value.draft ? 'draft' : 'open';
  const reviewers = [
    ...(value.requested_reviewers ?? []).flatMap(person => person ? [person.login] : []),
    ...(value.requested_teams ?? []).flatMap(group => group ? [group.name] : []),
  ];
  return {
    kind:'request',externalId:String(value.id),title:value.title,description:value.body,url:value.html_url,
    sourceBranch:value.head?.ref || null,author:value.user?.login ?? null,reviewers:[...new Set(reviewers)],
    status,updatedAt:value.updated_at,
  };
}

function parsePush(delivery:z.infer<typeof push>):Delivery|null {
  if (!delivery.ref.startsWith('refs/heads/')) return null;
  const name = delivery.ref.slice('refs/heads/'.length);
  if (!name) throw Error('Missing GitHub branch name');
  const repo = repository(delivery.repository);
  const item = branch(repo,name,delivery.deleted);
  if (delivery.deleted) return {repository:repo,pusher:null,items:[item]};
  return {
    repository:repo,
    pusher:delivery.sender ? {
      id:String(delivery.sender.id),login:delivery.sender.login,email:delivery.pusher?.email ?? null,
    } : null,
    items:[item,...delivery.commits.map((value) => ({
      kind:'commit' as const,sha:value.id,message:value.message,url:value.url,at:value.timestamp,
      author:value.author?.name ?? null,authorEmail:value.author?.email ?? null,authorId:value.author?.username ?? null,branch:name,
    }))],
  };
}

function parseWebhook(event:string | undefined, input:unknown):Delivery|null {
  switch (event) {
    case 'push':
      return parsePush(push.parse(input));
    case 'workflow_run': {
      const payload = workflowEvent.parse(input);
      return delivery(payload.repository,buildRecord(payload.workflow_run));
    }
    case 'deployment': {
      const payload = deploymentCreatedEvent.parse(input);
      return delivery(payload.repository,pendingDeployment(payload.deployment));
    }
    case 'deployment_status': {
      const payload = deploymentEvent.parse(input);
      const record = deploymentRecord(payload.deployment,payload.deployment_status);
      return record ? delivery(payload.repository,record) : null;
    }
    case 'code_scanning_alert': return codeScanning(input);
    case 'dependabot_alert': return dependabot(input);
    case 'create':
    case 'delete': {
      const value = ref.parse(input);
      if (value.ref_type==='tag') return null;
      const repo = repository(value.repository);
      return {repository:repo,pusher:null,items:[branch(repo,value.ref,event==='delete')]};
    }
    case 'pull_request': {
      const value = pullWebhook.parse(input);
      return {repository:repository(value.repository),pusher:null,items:[pull(value.pull_request)]};
    }
    case undefined:
      throw Error('Missing GitHub event header');
    default:
      return null;
  }
}

async function* pages<T>(api:ProviderApi, path:string, schema:z.ZodType<T>, query?:ApiQuery):AsyncIterable<T> {
  let page = await api.get(path,{per_page:100,...query});
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(page.url.href)) throw Error('GitHub repeated a pagination URL');
    visited.add(page.url.href);
    yield schema.parse(page.data);
    const link = header(page.headers,'link');
    const next = /<([^>]+)>\s*;\s*rel="next"/i.exec(link ?? '')?.[1];
    if (!next) return;
    page = await api.get(new URL(next,page.url));
  }
}

function repoPath(repo:Repository) {
  return '/repos/'+repositoryShape.shape.full_name.parse(repo.path).split('/').map(encodeURIComponent).join('/');
}

async function* builds(api:ProviderApi,path:string,from:number,to:number):AsyncIterable<NativeRecord[]> {
  const created = new Date(from).toISOString()+'..'+new Date(to).toISOString();
  let first = true;
  for await (const page of pages(api,path,workflowList,{created,per_page:20})) {
    // Search-filtered workflow runs are capped at 1,000 results per request series.
    if (first && page.total_count>=1000 && to-from>1000) {
      const middle = Math.floor((from+to)/2);
      yield* builds(api,path,from,middle);
      yield* builds(api,path,middle,to);
      return;
    }
    first = false;
    yield page.workflow_runs.filter(run=>Date.parse(run.created_at)>=from && Date.parse(run.created_at)<=to)
      .map(run=>nativeRecordSchema.parse(buildRecord(run)));
  }
}

async function latestDeployment(api:ProviderApi,path:string,deploy:z.output<typeof deploymentTime>) {
  let inactive = false;
  for await (const group of pages(api,path+'/'+deploy.id+'/statuses',deploymentChange.array(),{per_page:20})) {
    for (const change of group) {
      const record = deploymentRecord(deploy,change);
      if (record) return nativeRecordSchema.parse(record);
      inactive = true;
    }
  }
  return inactive ? undefined : nativeRecordSchema.parse(pendingDeployment(deploy));
}

async function* deployments(api:ProviderApi, path:string, range:CiHistoryRange) {
  for await (const group of pages(api,path,deploymentTime.array(),{per_page:20})) {
    const recent = group.filter(deploy=>Date.parse(deploy.created_at)>=range.from.getTime());
    for (const deploy of recent) {
      let record;
      try { record = await latestDeployment(api,path,deploy); }
      catch (error) {
        if (!(error instanceof ProviderFailure) || error.status!==404) throw error;
      }
      if (record) yield [record];
    }
    if (recent.length<group.length) return;
  }
}

const github:VcsAdapter = {
  verify(headers,body,secret) {
    return signatureMatches(header(headers,'x-hub-signature-256'),body,secret);
  },
  deliveryKey(headers) {
    return header(headers,'x-github-delivery');
  },
  parse(headers,input) {
    return parseWebhook(header(headers,'x-github-event'),input);
  },
  auth(token) {
    return {
      authorization:'Bearer '+token,
      accept:'application/vnd.github+json',
      'user-agent':'Taskcup',
      'x-github-api-version':'2022-11-28',
    };
  },
  async check(api) {
    user.parse((await api.get('/user')).data);
  },
  async *repositories(api) {
    for await (const page of pages(api,'/user/repos',repositoryShape.array())) yield page.map(repository);
  },
  async *branches(api,repo) {
    for await (const page of pages(api,repoPath(repo)+'/branches',branchShape.array()))
      yield page.map(value=>branch(repo,value.name));
  },
  async *requests(api,repo,since) {
    // Pull request list entries include two nested repositories and a Markdown body.
    const query = {state:'all',per_page:20,...(since && {sort:'updated',direction:'desc'})};
    const cutoff = since ? Date.parse(since) : -Infinity;
    for await (const page of pages(api,repoPath(repo)+'/pulls',pullShape.array(),query)) {
      const recent = page.filter(value=>Date.parse(value.updated_at)>cutoff);
      yield recent.map(pull);
      if (recent.length<page.length) return;
    }
  },
  async *ciHistory(api,repo,range) {
    const path = repoPath(repo);
    try {
      yield* builds(api,path+'/actions/runs',range.from.getTime(),range.to.getTime());
    } catch (error) {
      if (!(error instanceof ProviderFailure) || error.status!==404) throw error;
    }
    yield* deployments(api,path+'/deployments',range);
  },
  async pusherEmail(api,pusher) {
    const account = user.parse((await api.get('/user')).data);
    if (String(account.id)!==pusher.id) return null;
    // Sender comes from the webhook. Email is only a hint until /user/emails
    // independently proves that the matching GitHub account verified it.
    const hint = pusher.email?.toLowerCase();
    let primary:string | null = null;
    for await (const page of pages(api,'/user/emails',emailShape.array())) {
      for (const candidate of page) {
        if (!candidate.verified) continue;
        const email = candidate.email.toLowerCase();
        if (email===hint) return email;
        if (candidate.primary) primary = email;
      }
    }
    return primary;
  },
};

registerAdapter('github',github);
