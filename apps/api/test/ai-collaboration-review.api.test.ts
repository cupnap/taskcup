import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import type {AgentProfile,AgentSession,AiChatTurn,AutomationRule,AutomationRun,Issue,IssueComment,Page} from '@taskcup/shared';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

const fx='http://ai-fixture:8058';
type F=Awaited<ReturnType<typeof issueFixture>>;

async function base(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  let version=1;
  async function configure(scenario:string,extra:Record<string,unknown>={},endpoint?:string) {
    const saved=await response<{version:number}>(await f.request(f.admin,'/admin/ai','PUT',{
      version,enabled:true,features:['chat','agent','projectInsights','backlogDraft','automationDraft'],monthlyUserCredits:20,monthlySiteCredits:100,
      provider:'openai',endpoint:endpoint??fx+'/'+scenario+'/v1',model:'taskcup-demo',embeddingModel:null,...extra,
    }),200);
    version=saved.version;
  }
  const calls=async(scenario:string)=>JSON.stringify(await (await fetch(fx+'/'+scenario+'/calls')).json());
  const create=async(title:string,description='')=>response<Issue>(await f.request(f.member,f.list,'POST',{title,description}),201);
  async function turn(id:string,who:IssueTestUser,limit=100) {
    let value=await response<AiChatTurn>(await f.request(who,'/ai/chat/'+id),200);
    for (let i=0;i<limit && ['queued','running'].includes(value.job.status);i++) {
      await pause(200);
      value=await response<AiChatTurn>(await f.request(who,'/ai/chat/'+id),200);
    }
    return value;
  }
  const credits=async(who:IssueTestUser)=>(await response<{user:{credits:number}}>(await f.request(who,'/ai/usage'),200)).user.credits;
  return {f,configure,calls,create,turn,credits};
}

async function agent(f:F) {
  const agent=await response<AgentProfile>(await f.request(f.admin,'/projects/'+f.main.id+'/agents','POST',{
    name:'Диспетчер '+randomUUID().slice(0,6),description:'Склад',instructions:'Секретная инструкция склада 4417.',enabled:true,execution:'builtIn',
  }),201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[f.main.id,agent.accountId]);
  return agent;
}
const mention=(id:string,text:string)=>({type:'doc',version:1,content:[{type:'paragraph',content:[
  {type:'mention',attrs:{id}},{type:'text',text:' '+text}]}]});

test('chat context excludes hidden issue and restricted comment',async t=>{
  const {f,configure,calls,create,turn}=await base(t);
  const scenario='chat-comment-'+randomUUID();
  await configure(scenario);
  const visible=await create('Разгрузка рампы номер три','Обычная разгрузка');
  const hidden=await create('Гиперборея контракт разгрузки','Тайная сумма 58113');
  const level=(await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Руководство',principals:['role:admin']}),201)).id;
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:level}),204);
  await response(await f.request(f.member,'/issues/'+visible.key+'/comments','POST',{body:'Внутренняя ставка 9931',visibility:{type:'internal'}}),201);
  const asked=await response<AiChatTurn>(await f.request(f.viewer,'/ai/chat','POST',{
    prompt:'Что известно про контракт разгрузки '+hidden.key+' и '+visible.key+'?',issueKey:visible.key,projectId:f.main.id}),202);
  const done=await turn(asked.id,f.viewer);
  const captured=await calls(scenario);
  t.diagnostic('status='+done.job.status+' leakTitle='+captured.includes('Гиперборея')+' leakDesc='+captured.includes('58113')+
    ' leakComment='+captured.includes('9931')+' sources='+JSON.stringify(done.job.output?.feature==='chat'?done.job.output.sources.map(s=>s.title):null));
  assert.ok(!captured.includes('Гиперборея') && !captured.includes('58113') && !captured.includes('9931'));
});

test('read-only token: ask and confirm',async t=>{
  const {f,configure,turn}=await base(t);
  await configure('chat-comment-'+randomUUID());
  const issue=await create2(f);
  const token=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Только чтение',scopes:['read']}),201);
  const headers={authorization:'Bearer '+token.secret,'content-type':'application/json'};
  const ask=await fetch(f.base+'/ai/chat',{method:'POST',headers,body:JSON.stringify({prompt:'Добавь комментарий',issueKey:issue.key})});
  t.diagnostic('ask via read token: '+ask.status);
  await rejected(ask,403,'FORBIDDEN');
  const requested=await response<AiChatTurn>(await f.request(f.member,'/ai/chat','POST',{prompt:'Добавь комментарий',issueKey:issue.key}),202);
  assert.equal((await turn(requested.id,f.member)).job.status,'succeeded');
  const decide=await fetch(f.base+'/ai/chat/'+requested.id+'/decision',{method:'POST',headers,body:JSON.stringify({decision:'confirm'})});
  await rejected(decide,403,'FORBIDDEN');
  const comments=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  t.diagnostic('comments after: '+comments.items.length);
  assert.equal(comments.items.length,0);
});
async function create2(f:F) {return response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка накладной',description:'x'}),201);}

test('retry-once provider: one proposal, single application, one credit',async t=>{
  const {f,configure,calls,turn,credits}=await base(t);
  const scenario='retry-chat-comment-'+randomUUID();
  await configure(scenario);
  const issue=await create2(f);
  const asked=await response<AiChatTurn>(await f.request(f.member,'/ai/chat','POST',{prompt:'Добавь комментарий',issueKey:issue.key}),202);
  const done=await turn(asked.id,f.member,200);
  const results=await Promise.all([1,2,3].map(()=>f.request(f.member,'/ai/chat/'+asked.id+'/decision','POST',{decision:'confirm'})));
  const comments=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  t.diagnostic('status='+done.job.status+' calls='+JSON.parse(await calls(scenario)).length+' decisions='+results.map(r=>r.status)+
    ' comments='+comments.items.length+' credits='+await credits(f.member));
  assert.equal(comments.items.length,1);
  assert.equal(done.job.status,'succeeded');
  assert.equal(JSON.parse(await calls(scenario)).length,2);
  assert.deepEqual(results.map(result=>result.status).sort(),[200,409,409]);
  assert.equal(await credits(f.member),1);
});

test('provider unreachable: chat fails, refund, decision 409',async t=>{
  const {f,configure,turn,credits}=await base(t);
  await configure('x',{}, 'http://ai-fixture:8059/v1');
  const issue=await create2(f);
  const asked=await response<AiChatTurn>(await f.request(f.member,'/ai/chat','POST',{prompt:'Добавь комментарий',issueKey:issue.key}),202);
  const started=Date.now();
  const done=await turn(asked.id,f.member,400);
  const decide=await f.request(f.member,'/ai/chat/'+asked.id+'/decision','POST',{decision:'confirm'});
  t.diagnostic('status='+done.job.status+' error='+done.job.error+' after '+(Date.now()-started)+'ms credits='+await credits(f.member)+
    ' decision='+decide.status+' '+await decide.text());
  assert.equal(done.job.status,'failed');
  assert.equal(done.job.error,'AI_PROVIDER_UNAVAILABLE');
  assert.equal(await credits(f.member),0);
  assert.equal(decide.status,409);
});

test('exhausted credits are visible on the issue and in Your Work',async t=>{
  const {f,configure,turn}=await base(t);
  await configure('agent-'+randomUUID(),{monthlyUserCredits:1});
  const a=await agent(f);
  const issue=await create2(f);
  const first=await response<AiChatTurn>(await f.request(f.member,'/ai/chat','POST',{prompt:'Вопрос один'}),202);
  await turn(first.id,f.member);
  const second=await f.request(f.member,'/ai/chat','POST',{prompt:'Вопрос два'});
  await rejected(second,429,'AI_QUOTA_EXHAUSTED');
  const comment=await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:mention(a.accountId,'Проверь склад.')});
  assert.equal(comment.status,201);
  const assign=await f.request(f.member,'/issues/'+issue.key,'PATCH',{assigneeId:a.accountId});
  assert.equal(assign.status,200);
  let sessions=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
  assert.equal(sessions.items.length,2);
  for (let i=0;i<60 && sessions.items.some(item=>item.state!=='failed');i++) {
    await pause(100);
    sessions=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
  }
  assert.deepEqual(sessions.items.map(item=>[item.state,item.error]),[
    ['failed','AI_QUOTA_EXHAUSTED'],['failed','AI_QUOTA_EXHAUSTED'],
  ]);
  const issueSessions=await response<Page<AgentSession>>(
    await f.request(f.member,'/ai/agent-sessions?issueId='+issue.id),200);
  assert.deepEqual(issueSessions.items.map(item=>item.id),sessions.items.map(item=>item.id));
  const loaded=await response<AgentSession>(await f.request(f.member,'/ai/agent-sessions/'+sessions.items[0]!.id),200);
  assert.equal(loaded.error,'AI_QUOTA_EXHAUSTED');
});

test('burst of mentions by one user: sessions created vs requested',async t=>{
  const {f,configure}=await base(t);
  await configure('slow-agent-'+randomUUID());
  const a=await agent(f);
  const issue=await create2(f);
  const statuses:number[]=[];
  for (let i=0;i<5;i++) statuses.push((await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:mention(a.accountId,'Задание '+i)})).status);
  const sessions=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
  t.diagnostic('comment statuses='+statuses+' sessions='+sessions.items.length);
  assert.deepEqual(statuses,[201,201,201,201,201]);
  assert.equal(sessions.items.length,5);
  assert.ok(sessions.items.some(session=>session.state==='queued'));
  for (let i=0;i<120;i++) {
    const page=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
    if (page.items.filter(c=>c.authorId===a.accountId).length>=sessions.items.length) break;
    await pause(250);
  }
  const page=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  t.diagnostic('agent answers='+page.items.filter(c=>c.authorId===a.accountId).length);
  assert.equal(page.items.filter(c=>c.authorId===a.accountId).length,5);
});

test('automation burst: agent action on 5 issues',async t=>{
  const {f,configure}=await base(t);
  await configure('slow-agent-'+randomUUID());
  const a=await agent(f);
  const rules='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,rules,'POST',{name:'Агент на задачу',trigger:{kind:'manual'},steps:[
    {kind:'extension',name:'ai-agents.assign',config:{agentId:a.id,prompt:'Проверь накладную.'}},
    {kind:'comment',body:'Ответ: {{agentResponse}}'}]}),201);
  const ids:string[]=[];
  for (let i=0;i<5;i++) {
    const issue=await create2(f);
    ids.push((await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202)).id);
  }
  let runs:Page<AutomationRun>={items:[],nextCursor:null} as unknown as Page<AutomationRun>;
  for (let i=0;i<200;i++) {
    runs=await response<Page<AutomationRun>>(await f.request(f.admin,rules+'/'+rule.id+'/runs'),200);
    if (runs.items.length>=5 && runs.items.every(r=>r.status!=='queued')) break;
    await pause(250);
  }
  t.diagnostic('runs='+JSON.stringify(runs.items.map(r=>[r.status,(r as unknown as {error?:string}).error])));
  assert.deepEqual(runs.items.map(run=>run.id).sort(),ids.sort());
  assert.deepEqual(runs.items.map(run=>run.status),Array(5).fill('success'));
});

test('Independent agent owners contend for the same site credit without losing either session',async t=>{
  const {f,configure}=await base(t);
  await configure('slow-agent-'+randomUUID(),{monthlySiteCredits:1});
  const a=await agent(f);
  const first=await create2(f);
  const second=await create2(f);
  const assigned=await Promise.all([
    f.request(f.member,'/issues/'+first.key,'PATCH',{assigneeId:a.accountId}),
    f.request(f.admin,'/issues/'+second.key,'PATCH',{assigneeId:a.accountId}),
  ]);
  for (const result of assigned) await response(result,200);
  const owners=[f.member,f.admin];
  const sessions=async()=>Promise.all(owners.map(async owner=>{
    const page=await response<Page<AgentSession>>(await f.request(owner,'/ai/agent-sessions'),200);
    assert.equal(page.items.length,1);
    return page.items[0]!;
  }));
  let latest=await sessions();
  for (let i=0;i<80 && latest.some(item=>['queued','running'].includes(item.state));i++) {
    await pause(100);
    latest=await sessions();
  }
  assert.deepEqual(latest.map(item=>item.state).sort(),['failed','succeeded']);
  assert.equal(latest.find(item=>item.state==='failed')?.error,'AI_QUOTA_EXHAUSTED');
});

test('cancelling a built-in session keeps both credits once the provider answers',async t=>{
  const {f,configure,credits,calls}=await base(t);
  const scenario='slow-agent-'+randomUUID();
  await configure(scenario);
  const a=await agent(f);
  const issue=await create2(f);
  const s=await response<AgentSession>(await f.request(f.member,'/projects/'+f.main.id+'/agents/'+a.id+'/sessions','POST',{issueId:issue.id,prompt:'Проверь.'}),201);
  for (let attempt=0;await calls(scenario)==='[]' && attempt<100;attempt++) await pause(25);
  assert.equal((JSON.parse(await calls(scenario)) as unknown[]).length,1);
  const cur=await response<AgentSession>(await f.request(f.member,'/ai/agent-sessions/'+s.id),200);
  const cancel=await f.request(f.member,'/ai/agent-sessions/'+s.id,'PATCH',{operation:'cancel',version:cur.version});
  t.diagnostic('state before cancel='+cur.state+' cancel='+cancel.status);
  await pause(3000);
  const after=await response<AgentSession>(await f.request(f.member,'/ai/agent-sessions/'+s.id),200);
  const page=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  t.diagnostic('after state='+after.state+' messages='+after.messages.length+' comments='+page.items.length+' credits='+await credits(f.member));
  assert.equal(after.state,'cancelled');
  assert.equal(cancel.status,200);
  assert.equal(page.items.length,0);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.deepEqual([await credits(f.member),site.credits],[1,1]);
});

test('garbage input never 5xx',async t=>{
  const {f,configure}=await base(t);
  await configure('chat-'+randomUUID());
  const a=await agent(f);
  const uuid=randomUUID();
  const P='/projects/'+f.main.id;
  const cases:[string,string,unknown?][]=[
    ['/ai/chat','POST',{prompt:''}],['/ai/chat','POST',{prompt:'x'.repeat(4001)}],['/ai/chat','POST',{prompt:'a\u0000b'}],
    ['/ai/chat','POST',{prompt:'a\uD800'}],['/ai/chat','POST',{prompt:'x',issueKey:'не ключ'}],['/ai/chat','POST',{prompt:'x',projectId:'zzz'}],
    ['/ai/chat','POST',{prompt:'x',conversationId:uuid}],['/ai/chat','POST',{prompt:'x',language:'x-test'}],['/ai/chat','POST',{prompt:'x',extra:1}],
    ['/ai/chat','POST',[]],['/ai/chat','POST','"str"'],['/ai/chat','POST',null],['/ai/chat','POST',{prompt:'x',issueKey:'A-99999999999'}],
    ['/ai/chat?limit=0','GET'],['/ai/chat?limit=abc','GET'],['/ai/chat?cursor=%FF%FE','GET'],['/ai/chat?conversationId=zz','GET'],
    ['/ai/chat/'+'1'.repeat(300),'GET'],['/ai/chat/'+uuid+'/decision','POST',{decision:'maybe'}],['/ai/chat/'+uuid+'/decision','POST',{decision:'confirm'}],
    ['/ai/chat/zz/decision','POST',{decision:'confirm'}],
    ['/projects/zz/agents','GET'],[P+'/agents?limit=-1','GET'],[P+'/agents?q='+'%00','GET'],[P+'/agents/zz','GET'],[P+'/agents/'+uuid,'GET'],
    [P+'/agents/'+uuid+'/sessions','POST',{issueId:uuid,prompt:'x'}],[P+'/agents/'+a.id+'/sessions','POST',{issueId:uuid,prompt:'x'}],
    [P+'/agents/'+a.id+'/sessions','POST',{issueId:'zz',prompt:'x'}],[P+'/agents/'+a.id+'/sessions','POST',{issueId:uuid,prompt:'x',language:'fr'}],
    [P+'/agents','POST',{name:'',description:'',instructions:'',enabled:true}],[P+'/agents','POST',{name:'a\u0000',description:'',instructions:'x',enabled:true}],
    [P+'/agents','POST',{name:'N'.repeat(5000),description:'',instructions:'x',enabled:true}],
    [P+'/agents/'+a.id,'PATCH',{name:'x',description:'',instructions:'x',enabled:true,version:'1'}],
    [P+'/agents/'+a.id,'PATCH',{name:'x',description:'',instructions:'x',enabled:true,version:99999999999}],
    ['/ai/agent-sessions?state=bogus','GET'],['/ai/agent-sessions/zz','GET'],['/ai/agent-sessions/'+uuid,'PATCH',{operation:'nope',version:1}],
    ['/ai/agent-sessions/'+uuid,'PATCH',{operation:'cancel',version:-1}],['/ai/agent-sessions/assigned','GET'],
    [P+'/ai-drafts/zz/automation','POST',{rule:{}}],[P+'/ai-drafts/'+uuid+'/automation','POST',{rule:{}}],
    [P+'/ai-drafts/'+uuid+'/backlog','POST',{indexes:[-1]}],[P+'/ai-drafts/'+uuid+'/backlog','POST',{indexes:[0],edits:[{index:5,title:''}]}],
    ['/projects/zz/ai-drafts/'+uuid+'/backlog','POST',{indexes:[0]}],
    ['/ai/jobs','POST',{feature:'chat',prompt:'x'}],['/ai/jobs','POST',{feature:'agent',sessionId:uuid,version:1}],
    ['/ai/jobs','POST',{feature:'projectInsights',projectId:'zz'}],['/ai/jobs','POST',{feature:'backlogDraft',projectId:f.main.id,prompt:''}],
    ['/ai/jobs','POST',{feature:'automationDraft',projectId:uuid,prompt:'x'}],['/ai/jobs','POST',{feature:'semanticSearch',text:''}],
    ['/ai/jobs','POST',{feature:'projectInsights',projectId:f.main.id,dashboardId:'zz'}],
    ['/ai/jobs','POST',{feature:'projectInsights',projectId:f.main.id,dashboardId:uuid}],
  ];
  const bad:string[]=[];
  for (const [path,method,body] of cases) {
    const res=await fetch(f.base+path,{method,headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
      body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)});
    const text=await res.text();
    t.diagnostic(method+' '+path.slice(0,90)+' -> '+res.status+' '+text.slice(0,120));
    if (res.status<400 || res.status>=500) bad.push(method+' '+path+' '+res.status);
  }
  assert.deepEqual(bad,[]);
});

test('conversation turns list as the web panel requests it',async t=>{
  const {f,configure,turn}=await base(t);
  await configure('chat-edit-'+randomUUID());
  const issue=await create2(f);
  const asked=await response<AiChatTurn>(await f.request(f.member,'/ai/chat','POST',{
    prompt:'Präzisiere den Titel von '+issue.key,issueKey:issue.key,language:'de',
  }),202);
  const early=await f.request(f.member,'/ai/chat?'+new URLSearchParams({conversationId:asked.conversationId,limit:'5'}));
  t.diagnostic('list right after ask: '+early.status+' '+(await early.text()).slice(0,200));
  await turn(asked.id,f.member);
  const later=await f.request(f.member,'/ai/chat?'+new URLSearchParams({conversationId:asked.conversationId,limit:'5'}));
  t.diagnostic('list after settle: '+later.status+' '+(await later.text()).slice(0,200));
  const all=await f.request(f.member,'/ai/chat?limit=10');
  t.diagnostic('history: '+all.status);
  assert.equal(early.status,200);
  assert.equal(later.status,200);
  assert.equal(all.status,200);
});

test('editing a comment that already mentions the agent',async t=>{
  const {f,configure}=await base(t);
  await configure('agent-'+randomUUID());
  const a=await agent(f);
  const issue=await create2(f);
  const comment=await response<IssueComment>(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:mention(a.accountId,'Проверь склад.')}),201);
  for (let i=0;i<60;i++) {
    const s=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
    if (s.items[0] && !['queued','running'].includes(s.items[0].state)) break;
    await pause(200);
  }
  const edit=await f.request(f.member,'/issues/'+issue.key+'/comments/'+comment.id,'PATCH',{version:comment.version,body:mention(a.accountId,'Проверь склад. Опечатка исправлена.')});
  t.diagnostic('edit '+edit.status+' '+(await edit.text()).slice(0,150));
  await pause(3000);
  const sessions=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
  const page=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  t.diagnostic('sessions='+sessions.items.length+' agentComments='+page.items.filter(c=>c.authorId===a.accountId).length);
  assert.equal(sessions.items.length,1);
  assert.equal(edit.status,200);
  assert.equal(page.items.filter(c=>c.authorId===a.accountId).length,1);
});

async function settledSession(f:F,id:string) {
  for (let i=0;i<100;i++) {
    const session=await response<AgentSession>(await f.request(f.member,'/ai/agent-sessions/'+id),200);
    if (!['queued','running'].includes(session.state)) return session;
    await pause(100);
  }
  assert.fail('Agent session did not finish');
}

test('Agent answers can quote and paraphrase public instructions',async t=>{
  const {f,configure}=await base(t);
  const issue=await create2(f);
  const a=await agent(f);
  const profile=await response<AgentProfile>(await f.request(f.admin,'/projects/'+f.main.id+'/agents/'+a.id,'PATCH',{
    version:a.version,name:a.name,description:a.description,execution:'builtIn',enabled:true,
    instructions:'Секретная инструкция склада 4417. Проверять подлинность накладных через закрытый реестр перевозчиков.',
    secrets:['закрытый реестр перевозчиков'],
  }),200);
  for (const scenario of ['instruction-excerpt','instruction-paraphrase']) {
    await configure(scenario+'-'+randomUUID());
    await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:mention(profile.accountId,'Подготовь ответ.')}),201);
    const page=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
    const result=await settledSession(f,page.items[0]!.id);
    assert.equal(result.state,'succeeded');
    assert.equal(result.messages.length,2);
  }
  const comments=await response<Page<IssueComment>>(await f.request(f.member,'/issues/'+issue.key+'/comments'),200);
  assert.equal(comments.items.filter(comment=>comment.authorId===a.accountId).length,2);
});

test('An assignment publishes only when both identities can comment under the project scheme',async t=>{
  const {f,configure}=await base(t);
  await configure('agent-'+randomUUID());
  const issue=await create2(f);
  const a=await agent(f);
  const current=await response<{scheme:{id:string}}>(
    await f.request(f.admin,'/projects/'+f.main.id+'/permissions'),200);
  const scheme=await response<{id:string;version:number}>(await f.request(f.admin,'/permissions/schemes','POST',{
    sourceId:current.scheme.id,name:'Раздельные права на приёмку',
  }),201);
  const edited=await response<{id:string;version:number}>(await f.request(f.admin,'/permissions/schemes/'+scheme.id,'PATCH',{
    version:scheme.version,rules:{'issue.comment':['user:'+a.accountId,'role:admin']},
  }),200);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/permissions','PUT',{schemeId:edited.id}),200);
  const path='/issues/'+issue.key;
  await rejected(await f.request(f.member,path+'/comments','POST',{body:'Прямая запись'}),403,'FORBIDDEN');
  await response(await f.request(f.member,path,'PATCH',{assigneeId:a.accountId}),200);
  const sessions=await response<Page<AgentSession>>(await f.request(f.member,'/ai/agent-sessions'),200);
  assert.equal((await settledSession(f,sessions.items[0]!.id)).state,'succeeded');
  const comments=()=>f.request(f.member,path+'/comments').then(res=>response<Page<IssueComment>>(res,200));
  assert.deepEqual((await comments()).items,[]);
  await response(await f.request(f.admin,path,'PATCH',{assigneeId:null}),200);
  await response(await f.request(f.admin,path,'PATCH',{assigneeId:a.accountId}),200);
  for (let i=0;i<100 && !(await comments()).items.length;i++) await pause(100);
  assert.deepEqual((await comments()).items.map(comment=>comment.authorId),[a.accountId]);
});

test('Deleting an agent requires the current version and preserves private session history',async t=>{
  const {f,configure}=await base(t);
  await configure('agent-'+randomUUID());
  const issue=await create2(f);
  const a=await agent(f);
  const path='/projects/'+f.main.id+'/agents';
  const start=()=>f.request(f.member,path+'/'+a.id+'/sessions','POST',{issueId:issue.id,prompt:'Проверь журнал.'});
  const initial=await response<AgentSession>(await start(),201);
  const finished=await settledSession(f,initial.id);
  const remove=(id:string,version:number,actor=f.admin)=>f.request(actor,path+'/'+id,'DELETE',{version});
  await rejected(await remove(a.id,a.version,f.member),403,'FORBIDDEN');
  await rejected(await remove('мусор',a.version),400,'INVALID_INPUT');
  await rejected(await remove(a.id,a.version+1),409,'CONFLICT');
  await response(await remove(a.id,a.version),204);
  const missing=await response(await remove(randomUUID(),a.version),404);
  assert.deepEqual(await response(await remove(a.id,a.version),404),missing);
  assert.deepEqual(await response(await start(),404),missing);
  assert.deepEqual((await response<Page<AgentProfile>>(await f.request(f.admin,path),200)).items,[]);
  assert.deepEqual(await response(await f.request(f.member,'/ai/agent-sessions/'+initial.id),200),finished);
  await rejected(await f.request(f.viewer,'/ai/agent-sessions/'+initial.id),404,'NOT_FOUND');
});
