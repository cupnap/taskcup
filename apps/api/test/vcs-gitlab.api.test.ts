import {OutboundClient} from '../src/core/outbound';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import '../src/modules/vcs/providers/gitlab';
import { adapterFor, type ApiPage, type ProviderApi } from '../src/modules/vcs/provider';
import { createProviderApi } from '../src/modules/vcs/provider-api';
import {
  gitlabApiBranch, gitlabApiProjects, gitlabApiRequest, gitlabClosed, gitlabCreatedBranch,
  gitlabDeletedBranch, gitlabMerged, gitlabMergeRequestDocs, gitlabOpened, gitlabPush, gitlabPushDocs,
  gitlabRestDocs, gitlabTag, gitlabTagDocs, gitlabUsersDocs,
} from './fixtures/vcs/gitlab';

const pushHeaders = {'x-gitlab-event':'Push Hook'};
const mergeHeaders = {'x-gitlab-event':'Merge Request Hook'};
const base = new URL('http://gitlab.example.test/gitlab');
function adapter() {
  const instance = adapterFor('gitlab');
  assert.ok(instance,'GitLab integration should recognize documented provider events');
  return instance;
}

test('GitLab validates its token and UUID headers (https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers)', () => {
  const gitlab = adapter();
  const body = Buffer.from(JSON.stringify(gitlabPush));
  const secret = 'an-example-webhook-token';
  assert.equal(gitlab.verify({},body,secret),false);
  assert.equal(gitlab.verify({'x-gitlab-token':'x'},body,secret),false);
  assert.equal(gitlab.verify({'x-gitlab-token':'an-example-webhook-tokea'},body,secret),false);
  assert.equal(gitlab.verify({'x-gitlab-token':secret},body,secret),true);
  assert.equal(gitlab.verify({'x-gitlab-token':[secret,secret]},body,secret),false);
  const eventId = '13792a34-cac6-4fda-95a8-c58e00a3954e';
  assert.equal(gitlab.deliveryKey({'x-gitlab-event-uuid':eventId,'x-gitlab-webhook-uuid':'redelivery-id'}),eventId);
  assert.equal(gitlab.deliveryKey({'x-gitlab-event-uuid':eventId.toUpperCase()}),eventId);
  assert.equal(gitlab.deliveryKey({'x-gitlab-event-uuid':'garbage'}),undefined);
  assert.equal(gitlab.deliveryKey({'x-gitlab-webhook-uuid':'redelivery-id'}),undefined);
});

test(`GitLab decodes the documented push and its branch creation/removal variants (${gitlabPushDocs})`, () => {
  const gitlab = adapter();
  const event = gitlab.parse(pushHeaders,gitlabPush);
  assert.deepEqual(event?.repository,{externalId:'15',name:'Inventory demo',path:'example-group/inventory-demo',
    url:'http://example.com/example-group/inventory-demo'});
  assert.deepEqual(event?.pusher,{id:'4',login:'example-maintainer',email:'maintainer@example.test'});
  const branch = {kind:'branch',name:'master',url:'http://example.com/example-group/inventory-demo/-/tree/master',deleted:false};
  const commits = gitlabPush.commits.map((commit,index) => ({
    kind:'commit',sha:commit.id,message:commit.message,url:commit.url,
    author:commit.author.name,authorEmail:index === 0 ? commit.author.email : null,
    at:index===0 ? '2011-12-12T12:27:31.000Z' : '2012-01-03T21:36:29.000Z',branch:'master',
  }));
  assert.deepEqual(event?.items,[branch,...commits]);
  const name = 'FLY-123-validation/fix';
  const created = {kind:'branch',name,url:'http://example.com/example-group/inventory-demo/-/tree/FLY-123-validation%2Ffix',deleted:false};
  assert.deepEqual(gitlab.parse(pushHeaders,gitlabCreatedBranch)?.items,[created]);
  assert.deepEqual(gitlab.parse(pushHeaders,gitlabDeletedBranch)?.items,[{...created,deleted:true}]);
  assert.equal(gitlab.parse(pushHeaders,{...gitlabPush,user_email:'[REDACTED]'})?.pusher?.email,null);
  assert.equal(gitlab.parse(pushHeaders,{...gitlabPush,user_id:null,user_username:null,user_email:null})?.pusher,null);
  assert.throws(() => gitlab.parse(pushHeaders,{...gitlabPush,project_id:'15'}));
  assert.throws(() => gitlab.parse(pushHeaders,{...gitlabPush,project_id:16}));
  assert.throws(() => gitlab.parse(pushHeaders,{...gitlabPush,commits:[{...gitlabPush.commits[0],timestamp:123}]}));
  assert.throws(() => gitlab.parse(pushHeaders,{...gitlabPush,commits:[{...gitlabPush.commits[0],timestamp:'not a date'}]}));
});

test(`GitLab ignores the documented Tag Push Hook (${gitlabTagDocs})`, () => {
  const gitlab = adapter();
  assert.equal(gitlab.parse({'x-gitlab-event':'Tag Push Hook'},gitlabTag),null);
  assert.throws(() => gitlab.parse({'x-gitlab-event':'Tag Push Hook'},{object_kind:'tag_push'}));
  assert.throws(() => gitlab.parse(pushHeaders,gitlabTag));
});

test(`GitLab maps merge request open, update, draft, merged and closed payloads (${gitlabMergeRequestDocs})`, () => {
  const gitlab = adapter();
  const opened = gitlab.parse(mergeHeaders,gitlabOpened);
  const details = {
    kind:'request',externalId:'16',title:gitlabOpened.object_attributes.title,
    description:gitlabOpened.object_attributes.description,url:gitlabOpened.object_attributes.url,
    sourceBranch:gitlabOpened.object_attributes.source_branch,status:'open',author:'Example Request Author',
    reviewers:['Reviewer'],updatedAt:'2026-01-16T05:56:25.000Z',
  };
  assert.equal(opened?.repository.externalId,'2');
  assert.equal(opened?.pusher,null);
  assert.deepEqual(opened?.items,[details]);
  const draft = {...gitlabOpened,object_attributes:{...gitlabOpened.object_attributes,action:'update',draft:true}};
  assert.deepEqual(gitlab.parse(mergeHeaders,draft)?.items,[{...details,status:'draft'}]);
  const {draft:_draft,...legacy} = draft.object_attributes;
  assert.deepEqual(gitlab.parse(mergeHeaders,{...draft,object_attributes:{...legacy,work_in_progress:true}})?.items,[{...details,status:'draft'}]);
  assert.deepEqual(gitlab.parse(mergeHeaders,gitlabMerged)?.items,[
    {...details,status:'merged',author:null,updatedAt:'2026-01-16T05:56:25.000Z'},
  ]);
  assert.deepEqual(gitlab.parse(mergeHeaders,gitlabClosed)?.items,[
    {...details,status:'closed',author:null,description:null,sourceBranch:null,updatedAt:'2026-01-17T12:44:50.000Z'},
  ]);
  assert.throws(() => gitlab.parse(mergeHeaders,{...gitlabOpened,
    object_attributes:{...gitlabOpened.object_attributes,target_project_id:99},
  }));
});

function gitlabApi(get:(url:URL)=>{data:unknown;headers?:ApiPage['headers']}):ProviderApi {
  return {
    base,
    get(path,query) {
      const url = path instanceof URL ? new URL(path) : new URL(base.href+path);
      for (const [key,value] of Object.entries(query ?? {})) url.searchParams.set(key,String(value));
      const page = get(url);
      return Promise.resolve({url,data:page.data,headers:page.headers ?? {}});
    },
  };
}

async function gather<T>(pages:AsyncIterable<T[]>) {
  const items:T[] = [];
  for await (const page of pages) items.push(...page);
  return items;
}

async function localGitlab(
  t:TestContext,
  get:(url:URL)=>{data:unknown;headers?:ApiPage['headers']},
) {
  const prior = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1/32';
  const authentication:unknown[] = [];
  const server = createServer((request,response) => {
    authentication.push(request.headers['private-token']);
    const authority = server.address();
    if (!authority || typeof authority==='string') throw Error('GitLab fixture requires a TCP address');
    try {
      const url = new URL(request.url ?? '/',`http://127.0.0.1:${authority.port}`);
      const page = get(url);
      response.writeHead(200,{'content-type':'application/json',...page.headers}).end(JSON.stringify(page.data));
    } catch {
      response.writeHead(500).end();
    }
  });
  t.after(async () => {
    if (prior===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = prior;
    await new Promise<void>((resolve,reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });
  await new Promise<void>((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  const bound = server.address();
  assert.ok(bound && typeof bound==='object');
  const token = 'example-access-token';
  return {
    authentication,token,
    api:createProviderApi(new OutboundClient(),`http://127.0.0.1:${bound.port}/gitlab`,adapter(),token,new AbortController().signal),
  };
}

test(`GitLab REST discovery follows keyset Link, branch/merge request pages follow the provider, and loop/foreign links fail closed (${gitlabRestDocs}; https://docs.gitlab.com/api/branches/#list-repository-branches; https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests; https://docs.gitlab.com/api/projects/#list-all-projects)`, async t => {
  const gitlab = adapter();
  const calls:URL[] = [];
  const root = '/gitlab/api/v4';
  const {api,token,authentication} = await localGitlab(t,url => {
    calls.push(url);
    if (url.pathname === root+'/user') return {data:{id:4}};
    if (url.pathname === root+'/projects/15') return {data:gitlabApiProjects[0]};
    if (url.pathname === root+'/projects') {
      if (url.searchParams.get('id_after')) return {data:[gitlabApiProjects[1]]};
      const next = new URL(url.href);
      next.searchParams.set('id_after','15');
      return {data:[gitlabApiProjects[0]],headers:{link:`<${next}>; rel="next"`}};
    }
    if (url.pathname === root+'/projects/15/repository/branches') return url.searchParams.get('page')==='2'
      ? {data:[{...gitlabApiBranch,name:'FLY-123-main',commit:null}]}
      : {data:[gitlabApiBranch],headers:{'x-next-page':'2','x-page':'1'}};
    if (url.pathname === root+'/projects/15/merge_requests') {
      const closed = {...gitlabApiRequest,state:'closed',iid:17,author:null,reviewers:[]};
      return url.searchParams.get('page')==='2'
        ? {data:[closed],headers:{'x-next-page':''}}
        : {data:[gitlabApiRequest],headers:{'x-next-page':'2'}};
    }
    assert.fail('Unexpected GitLab request '+url.pathname);
  });
  assert.deepEqual(gitlab.auth(token),{'private-token':token});
  await gitlab.check(api);
  const repos = await gather(gitlab.repositories(api));
  assert.deepEqual(repos.map(repo=>repo.externalId),['15','2']);
  assert.deepEqual(repos.map(repo=>repo.path),['example-group/inventory-demo','example-group/flight-management']);
  assert.deepEqual(await gather(gitlab.branches(api,repos[0]!)),[
    {kind:'branch',name:'main',url:gitlabApiBranch.web_url,deleted:false,at:'2024-06-28T10:44:20.000Z'},
    {kind:'branch',name:'FLY-123-main',url:gitlabApiBranch.web_url,deleted:false,at:null},
  ]);
  const requests = await gather(gitlab.requests(api,repos[0]!));
  assert.deepEqual(requests.map(({externalId,status,description,author,reviewers,updatedAt}) =>
    ({externalId,status,description,author,reviewers,updatedAt})),[
    {externalId:'16',status:'merged',description:null,author:'Example Request Author',reviewers:['Reviewer'],updatedAt:'2026-01-16T05:56:25.000Z'},
    {externalId:'17',status:'closed',description:null,author:null,reviewers:[],updatedAt:'2026-01-16T05:56:25.000Z'},
  ]);
  assert.deepEqual(calls.map(url=>[url.pathname,url.searchParams.get('page')]),[
    [root+'/user',null],
    [root+'/projects',null],
    [root+'/projects/15',null],
    [root+'/projects',null],
    [root+'/projects',null],
    [root+'/projects/15/repository/branches',null],
    [root+'/projects/15/repository/branches','2'],
    [root+'/projects/15/merge_requests',null],
    [root+'/projects/15/merge_requests','2'],
  ]);
  assert.equal(calls[1]?.searchParams.get('membership'),'true');
  assert.equal(calls[3]?.searchParams.get('pagination'),'keyset');
  assert.equal(calls[7]?.searchParams.get('state'),'all');
  assert.equal(calls[7]?.searchParams.get('scope'),'all');
  assert.equal(authentication.length,calls.length);
  assert.ok(authentication.every(value => value===token));
  const foreignLink = gitlabApi(() => ({data:[],headers:{link:'<http://untrusted.example.test/api/v4/projects>; rel="next"'}}));
  await assert.rejects(gather(gitlab.repositories(foreignLink)));
  const loopLink = gitlabApi(url => ({data:[],headers:{link:`<${url}>; rel="next"`}}));
  await assert.rejects(gather(gitlab.repositories(loopLink)));
});

test(`GitLab commit message commands resolve the active pusher by provider ID and require a provider-owned public email (${gitlabUsersDocs})`, async () => {
  const gitlab = adapter();
  assert.ok(gitlab.pusherEmail);
  const pusher = {id:'4',login:'example-maintainer',email:'different-commit-author@example.com'};
  const lookup = (profile:unknown) => gitlabApi(url => {
    assert.equal(url.pathname,'/gitlab/api/v4/users/4');
    return {data:profile};
  });
  const profile = {id:4,state:'active',bot:false,public_email:'Maintainer@example.test'};
  assert.equal(await gitlab.pusherEmail(lookup(profile),pusher),'maintainer@example.test');
  assert.equal(await gitlab.pusherEmail(lookup({...profile,id:9}),pusher),null);
  assert.equal(await gitlab.pusherEmail(lookup({...profile,state:'blocked'}),pusher),null);
  assert.equal(await gitlab.pusherEmail(lookup({...profile,bot:true}),pusher),null);
  assert.equal(await gitlab.pusherEmail(lookup({...profile,public_email:null}),pusher),null);
  assert.equal(await gitlab.pusherEmail(lookup({...profile,public_email:''}),pusher),null);
});
