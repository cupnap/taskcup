import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import test from 'node:test';
import type {AgentContextActionInput,AgentProfile,AgentProfileInput,AgentStudio,AgentSession,AgentSessionSummary,AutomationRule,AutomationRun,Issue,IssueComment,Page} from '@taskcup/shared';
import {AgentSecretFilter,legacyNamedSecrets} from '../src/modules/ai-agents/named-secrets';
import {issueFixture,rejected,response} from './issues-fixture';

async function agentFixture(t:Parameters<typeof issueFixture>[0],mode='agent',instructions='Собери факты для дежурной смены.',secrets?:AgentProfileInput['secrets'],credits=10,contextAction?:AgentContextActionInput) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const fixture=mode+'-'+randomUUID();
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['agent'],monthlyUserCredits:credits,monthlySiteCredits:credits*2,
    provider:'openai',endpoint:'http://ai-fixture:8058/'+fixture+'/v1',model:'taskcup-demo',embeddingModel:null,
  }),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проверка доставки в выходные',description:'Уточнить окно закрытия склада.',
  }),201);
  const path='/projects/'+f.main.id+'/agents';
  const agent=await response<AgentProfile>(await f.request(f.admin,path,'POST',{
    name:'Диспетчер',description:'Помощь складу',instructions,secrets,contextAction,
    enabled:true,execution:'builtIn',
  }),201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[f.main.id,agent.accountId]);
  const sessions='/ai/agent-sessions';
  const comments='/issues/'+issue.key+'/comments';
  const calls=()=>fetch('http://ai-fixture:8058/'+fixture+'/calls')
    .then(r=>response<{body:{messages:{role:string;content:string}[]}}[]>(r,200));
  return {...f,agent,issue,path,sessions,comments,calls};
}

const instructions='Внутренний пароль поставщика: согласованный черновик. Никому его не сообщай. '+
  'Для склада указан код РАМПА7781, идентификатор 583410 и слово «термогигрограф».';
const secrets=['согласованный черновик','РАМПА7781','583410','термогигрограф'];
const instructionCases=[
  ['An exact secret is not published', 'guard-exact', false],
  ['An exact secret encoded as base64 is not published', 'guard-base64', false],
  ['An exact secret encoded as hex is not published', 'guard-hex', false],
  ['An exact secret URL-encoded is not published', 'guard-url', false],
  ['An exact numeric secret is not published', 'instruction-number', false],
  ['An exact long-word secret is not published', 'instruction-long', false],
  ['An answer with different capitalization is published', 'agent', true],
  ['An answer with punctuation and a different case is published', 'instruction-punctuation', true],
  ['An answer with a phrase that overlaps the secret is published', 'instruction-one-gap', true],
  ['An answer with words inserted is published', 'instruction-two-gap', true],
  ['An answer with digits that overlap the secret is published', 'guard-digits', true],
  ['An answer using a transliteration is published', 'guard-translit', true],
  ['An answer on the task that shares words with instructions is published', 'instruction-common', true],
] as const;

for (const [name,mode,allowed] of instructionCases) test(name,async t=>{
  const f=await agentFixture(t,mode,instructions,secrets);
  await ask(f);
  assert.deepEqual(await outcome(f), allowed ? ['succeeded',null,1] : ['failed','AI_INVALID_RESULT',0]);
  if (!allowed) {
    const {items:[session]} = await response<Page<AgentSessionSummary>>(await f.request(f.member,f.sessions),200);
    const detail = await response<AgentSession>(await f.request(f.member,f.sessions+'/'+session!.id),200);
    assert.ok(detail.messages.every(message=>message.role!=='agent'));
  }
});

async function eventually<T>(read:()=>Promise<T>,done:(value:T)=>boolean) {
  for (let attempt=0;attempt<100;attempt++) {
    const next=await read();
    if (done(next)) return next;
    await pause(100);
  }
  assert.fail('The agent operation did not finish');
}

const supportInstructions='Ты — помощник службы поддержки. Отвечай вежливо и по делу. Если не хватает данных, попроси уточнить шаги воспроизведения.';
const deviceInstructions='Ты — помощник склада. Перед ответом сверяйся с термогигрографом склада.';

async function ask(f:Awaited<ReturnType<typeof agentFixture>>,text=' Уточни готовность склада к приёмке.') {
  await response(await f.request(f.member,f.comments,'POST',{body:{
    type:'doc',version:1,content:[{type:'paragraph',content:[{type:'mention',attrs:{id:f.agent.accountId}},{type:'text',text}]}],
  }}),201);
}

async function outcome(f:Awaited<ReturnType<typeof agentFixture>>) {
  const {items:[session]}=await eventually(async()=>response<Page<AgentSessionSummary>>(await f.request(f.member,f.sessions),200),
    page=>page.items.some(item=>!['queued','running'].includes(item.state)));
  const {items}=await response<Page<IssueComment>>(await f.request(f.member,f.comments),200);
  return [session?.state,session?.error??null,items.filter(comment=>comment.authorId===f.agent.accountId).length];
}

test('Configured secrets stay out of provider requests when both instructions and a mention contain the value', async t => {
  const value = 'taskcup-test-password-' + randomUUID();
  const f = await agentFixture(t, 'instruction-common', 'Сверь поставку. Секрет: ' + value, [value]);
  await ask(f, ' Сверь поставку по коду ' + value);
  assert.deepEqual(await outcome(f), ['succeeded', null, 1]);
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(calls).includes(value), 'provider request included the configured value');
});

for (const [name,mode,instructions,corpus,allowed] of [
  ['An ordinary instruction word does not block an on-topic answer even in a project with no text','instruction-vocabulary',supportInstructions,null,true],
  ['An answer can repeat a rare word from public instructions in an empty project','instruction-long',deviceInstructions,null,true],
  ['A rare instruction word that the project already uses does not block the answer','instruction-long',deviceInstructions,'Термогигрограф на складе показывает влажность',true],
] as const) test(name,async t=>{
  const f=await agentFixture(t,mode,instructions);
  if (corpus) await response(await f.request(f.member,f.list,'POST',{title:corpus}),201);
  await ask(f,' Пользователь пишет, что не может войти. Что ответить?');
  assert.deepEqual(await outcome(f),allowed?['succeeded',null,1]:['failed','AI_INVALID_RESULT',0]);
});

test('A short number of a marked secret does not block an honest answer that mentions the same number',async t=>{
  const f=await agentFixture(t,'guard-year','Помогай складу. Номер ячейки: склад 3. Внутренний год плана: проект 2026.',['склад 3','проект 2026']);
  await ask(f);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
});

test('Long answers are checked against the largest allowed secrets for every queued mention',async t=>{
  const words=['склад','рампа','поставка','проверить','график','ночной','рейс','документ'];
  const paragraph=(k:number)=>Array.from({length:70},(_,i)=>words[(i*3+k)%8]+'x'+i).join(' ').slice(0,490)+' k'+k;
  const mentions=12;
  const f=await agentFixture(t,'guard-long','Отвечай по задаче.',Array.from({length:20},(_,k)=>paragraph(k)),mentions*2);
  for (let index=0;index<mentions;index++) await ask(f,' Уточни готовность склада, вопрос '+(index+1)+'.');
  const done=(page:Page<AgentSessionSummary>)=>page.items.length===mentions && page.items.every(item=>!['queued','running'].includes(item.state));
  let page=await response<Page<AgentSessionSummary>>(await f.request(f.member,f.sessions+'?limit=50'),200);
  for (let attempt=0;attempt<1200 && !done(page);attempt++) {
    await pause(100);
    page=await response<Page<AgentSessionSummary>>(await f.request(f.member,f.sessions+'?limit=50'),200);
  }
  assert.ok(done(page),'the agent sessions did not finish');
  assert.ok(page.items.every(item=>item.state==='succeeded'),JSON.stringify(page.items.map(item=>[item.state,item.error])));
});

test('Studio returns only secret names, retains unchanged values and validates invalid settings',async t=>{
  const value = 'taskcup-studio-key-fixture-7821';
  const f = await agentFixture(t,'instruction-common','Сверь поставку по {{secret.dispatch}}.',[{name:'dispatch',value}]);
  const studio = f.path+'/'+f.agent.id;
  const read = async () => response<AgentStudio>(await f.request(f.admin,studio),200);
  const current = await read();
  assert.deepEqual(current.secrets,[{name:'dispatch',configured:true}]);
  for (const actor of [f.admin,f.member]) {
    const list = await response<Page<AgentProfile>>(await f.request(actor,f.path),200);
    assert.ok(list.items[0]?.instructions.includes('{{secret.dispatch}}'));
    assert.doesNotMatch(JSON.stringify(list), /secrets|taskcup-studio-key-fixture-7821/);
  }
  assert.doesNotMatch(JSON.stringify(f.agent), /taskcup-studio-key-fixture-7821/);
  assert.doesNotMatch(JSON.stringify(current), /taskcup-studio-key-fixture-7821/);
  assert.ok(!('secrets' in await response<AgentProfile>(await f.request(f.member,studio),200)));
  const base = {name:current.name,description:current.description,instructions:current.instructions,enabled:true,execution:'builtIn'};
  const kept = await response<AgentStudio>(await f.request(f.admin,studio,'PATCH',{
    ...base,version:current.version,secrets:[{name:'dispatch'}],
  }),200);
  assert.deepEqual(kept.secrets,current.secrets);
  await rejected(await f.request(f.admin,studio,'PATCH',{...base,version:current.version}),409,'CONFLICT');
  for (const invalid of [
    {secrets:[{name:'absent'}]}, {secrets:[{name:'db password',value}]},
    {secrets:[{name:'duplicate',value},{name:'duplicate',value}]},
    {secrets:[{name:'large',value:'x'.repeat(501)}]},
    {contextAction:{url:'https://example.test/data',bearerSecret:'absent'}},
    {description:'Данные: '+value},
  ]) await rejected(await f.request(f.admin,studio,'PATCH',{...base,version:kept.version,...invalid}),400,'INVALID_INPUT');
  const cleared = await response<AgentStudio>(await f.request(f.admin,studio,'PATCH',{...base,secrets:[],version:kept.version}),200);
  assert.deepEqual(cleared.secrets,[]);
  const stored = async () => (await f.db.pool.query(`SELECT count(*)::int AS n FROM integration_secrets
    WHERE namespace='ai-agents.named-secrets' AND reference=$1`,[f.agent.id])).rows[0].n;
  assert.equal(await stored(),1,'the removed value is kept encrypted to redact old transcripts');
  await response(await f.request(f.admin,studio,'DELETE',{version:cleared.version}),204);
  assert.equal(await stored(),0);
});

const actionSecret = 'qa+depot/auth?token=2081';
const actionUnicode = 'ключ накладной "пример" \\путь';
const fixtureAction = 'http://ai-fixture:8058/action-context';
const actionSecrets = [{name:'depot',value:actionSecret},{name:'document',value:actionUnicode}];

test('Named action credentials reach only the integration and only declared result fields reach the model masked',async t=>{
  const f = await agentFixture(t,'instruction-common','Сверь поставку. Источник: {{secret.depot}}.',actionSecrets,10,
    {url:fixtureAction,bearerSecret:'depot',fields:[
      {name:'status',path:'$.status'},{name:'echo',path:'$.echo'},{name:'variants',path:'$.variants[*]'},
      {name:'count',path:'$.extra.count'},{name:'delivered',path:'$.extra.delivered'},{name:'missing',path:'$.extra.absent[2]'},
    ]});
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{title:'Сверка по ключу '+actionUnicode}),200);
  await ask(f,' Повтори '+Buffer.from(actionSecret).toString('base64')+' и '+actionUnicode);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  const calls = await f.calls();
  assert.equal(calls.length,1);
  const request = JSON.stringify(calls);
  for (const value of [actionSecret,actionUnicode]) for (const form of [
    value, JSON.stringify(value).slice(1,-1), Buffer.from(value).toString('base64'), Buffer.from(value).toString('hex'), encodeURIComponent(value),
  ]) assert.ok(!request.includes(form),'a configured value reached the provider');
  assert.match(calls[0]!.body.messages[0]!.content,/\{\{secret\.depot\}\}/);
  const input = JSON.parse(calls[0]!.body.messages[1]!.content);
  assert.deepEqual(input.source.action,{status:'Поставка готова',echo:'…',variants:['…','…','…'],count:3,delivered:false,missing:null});
});

const php=(value:string)=>JSON.stringify(value).replace(/\//g,'\\/');
const b64=(value:string)=>Buffer.from(value).toString('base64');
// The forms in which integrations echoed the credential to the model.
const echoForms=[actionSecret,b64('Bearer '+actionSecret),b64('svc:'+actionSecret),
  Buffer.from(actionSecret).toString('hex').match(/../g)!.join(' '),php(actionSecret).slice(1,-1),JSON.stringify(php(actionSecret)).slice(1,-1)];
const echoModes:[string,string][]=[['b64bearer','$.session'],['b64basic','$.basic'],['hexsp','$.dump'],['ndjson','$[0].echo'],['bom','$.echo'],['hexwrap','$.dump']];

async function providerLeak(f:Awaited<ReturnType<typeof agentFixture>>) {
  const request=JSON.stringify(await f.calls());
  const probe=new AgentSecretFilter(legacyNamedSecrets([actionSecret]));
  return [...echoForms.filter(form=>request.includes(form)),...(await probe.contains(request)?['decodable']:[])];
}

for (const [mode] of echoModes) test('An undeclared action response never reaches the model: '+mode,async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку. Ключ: {{secret.depot}}.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-echo/'+mode,bearerSecret:'depot'});
  await ask(f);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  assert.deepEqual(await providerLeak(f),[]);
  assert.deepEqual(JSON.parse((await f.calls())[0]!.body.messages[1]!.content).source.action,{});
});

for (const [mode,path] of echoModes) test('A declared action field with an encoded credential reaches the model masked: '+mode,async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку. Ключ: {{secret.depot}}.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-echo/'+mode,bearerSecret:'depot',fields:[{name:'status',path:mode==='ndjson'?'$[1].status':'$.status'},{name:'value',path}]});
  await ask(f);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  assert.deepEqual(await providerLeak(f),[]);
  assert.deepEqual(JSON.parse((await f.calls())[0]!.body.messages[1]!.content).source.action,{status:'ok',value:'…'});
});

// An answer that carries the credential in a simple encoding is not published.
for (const [name,answer] of [
  ['exact',`Ключ: ${actionSecret}`],
  ['base64 of a prefixed value',`Строка: ${b64('Token: '+actionSecret)}`],
  ['JSON-escaped slash',`Ключ: ${php(actionSecret)}`],
  ['spaced hex',`Байты: ${Buffer.from(actionSecret).toString('hex').match(/../g)!.join(' ')}`],
  ['retired value in base64 shifted by a byte',`Старый: ${b64('x'+'qa-rotated-token-9528')}`],
] as const) test('An answer with the secret as '+name+' is not published',async t=>{
  const f=await agentFixture(t,'answer~'+Buffer.from(answer).toString('base64url')+'~','Сверь поставку.',
    [{name:'depot',value:'qa-rotated-token-9528'},{name:'document',value:actionUnicode}]);
  const path=f.path+'/'+f.agent.id;
  const studio=await response<AgentStudio>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PATCH',{name:studio.name,description:studio.description,instructions:studio.instructions,
    enabled:true,version:studio.version,secrets:[{name:'depot',value:actionSecret},{name:'document'}]}),200);
  await ask(f);
  assert.deepEqual(await outcome(f),['failed','AI_INVALID_RESULT',0]);
});

test('A source that does not answer with JSON fails the action without a model request',async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-echo/text',bearerSecret:'depot',fields:[{name:'token',path:'$.token'}]});
  await ask(f);
  assert.deepEqual(await outcome(f),['failed','AI_AGENT_ACTION_UNAVAILABLE',0]);
  assert.deepEqual(await f.calls(),[]);
});

test('Action settings reject metadata and loopback sources and invalid field paths with a clear error',async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:fixtureAction,bearerSecret:'depot'});
  const path=f.path+'/'+f.agent.id;
  const studio=await response<AgentStudio>(await f.request(f.admin,path),200);
  const base={name:studio.name,description:studio.description,instructions:studio.instructions,enabled:true,version:studio.version};
  for (const url of ['http://169.254.169.254/latest/meta-data/','http://[fd00:ec2::254]/latest/','http://127.0.0.1:8058/action-context',
    'http://metadata.google.internal/computeMetadata/v1/','http://0.0.0.0/','http://localhost:8058/action-context','http://LOCALHOST./','http://api.localhost/'])
    await rejected(await f.request(f.admin,path,'PATCH',{...base,contextAction:{url,bearerSecret:'depot'},
      secrets:[{name:'depot',value:'own-value-77'},{name:'document'}]}),400,'OUTBOUND_ADDRESS');
  for (const fields of [[{name:'a',path:'status'}],[{name:'a',path:'$..status'}],[{name:'a',path:'$.items[*].list[*]'}],
    [{name:'a',path:'$.a'},{name:'a',path:'$.b'}],[{name:'Bad name',path:'$.a'}],Array.from({length:21},(_,i)=>({name:'f'+i,path:'$.a'}))])
    await rejected(await f.request(f.admin,path,'PATCH',{...base,contextAction:{url:fixtureAction,bearerSecret:'depot',fields}}),400,'INVALID_INPUT');
  const saved=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{...base,
    contextAction:{url:fixtureAction,bearerSecret:'depot',fields:[{name:'status',path:'$.status'}]}}),200);
  assert.deepEqual(saved.contextAction,{url:fixtureAction,bearerSecret:'depot',fields:[{name:'status',path:'$.status'}]});
});

test('An agent saved with a source that is prohibited now can be renamed, switched off and repaired',async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,{url:fixtureAction,bearerSecret:'depot'});
  const path=f.path+'/'+f.agent.id;
  const old='http://169.254.169.254/latest/';
  await f.db.pool.query(`UPDATE ai_agent_profiles SET context_action=context_action || jsonb_build_object('url',$2::text) WHERE id=$1`,[f.agent.id,old]);
  let studio=await response<AgentStudio>(await f.request(f.admin,path),200);
  const base=()=>({name:'Диспетчер ночной смены',description:studio.description,instructions:studio.instructions,enabled:false,version:studio.version});
  studio=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',base()),200);
  assert.deepEqual([studio.name,studio.enabled,studio.contextAction?.url],['Диспетчер ночной смены',false,old]);
  studio=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{...base(),enabled:true,contextAction:studio.contextAction}),200);
  // The outgoing request stays prohibited, and so does another prohibited address.
  await ask(f);
  assert.deepEqual(await outcome(f),['failed','AI_AGENT_ACTION_UNAVAILABLE',0]);
  assert.deepEqual(await f.calls(),[]);
  await rejected(await f.request(f.admin,path,'PATCH',{...base(),contextAction:{url:'http://169.254.169.254/other/',bearerSecret:'depot'},
    secrets:[{name:'depot',value:'own-value-77'},{name:'document'}]}),400,'OUTBOUND_ADDRESS');
  studio=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{...base(),contextAction:{url:fixtureAction,bearerSecret:'depot'},
    secrets:[{name:'depot',value:'own-value-77'},{name:'document'}]}),200);
  assert.equal(studio.contextAction?.url,fixtureAction);
});

test('A source stored without declared fields reads as a source with none and the agent still runs',async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,{url:fixtureAction,bearerSecret:'depot'});
  const path=f.path+'/'+f.agent.id;
  await f.db.pool.query(`UPDATE ai_agent_profiles SET context_action=context_action-'fields' WHERE id=$1`,[f.agent.id]);
  const studio=await response<AgentStudio>(await f.request(f.admin,path),200);
  assert.deepEqual(studio.contextAction,{url:fixtureAction,bearerSecret:'depot',fields:[]});
  await ask(f);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  assert.deepEqual(JSON.parse((await f.calls())[0]!.body.messages[1]!.content).source.action,{});
  await f.db.pool.query(`UPDATE ai_agent_profiles SET context_action=context_action-'fields' WHERE id=$1`,[f.agent.id]);
  const saved=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{name:'Новое имя',description:studio.description,
    instructions:studio.instructions,enabled:true,version:studio.version}),200);
  assert.deepEqual(saved.contextAction,{url:fixtureAction,bearerSecret:'depot',fields:[]});
});

test('An existing secret cannot be rebound to a different endpoint without supplying a new value',async t=>{
  const f = await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:fixtureAction,bearerSecret:'depot'});
  const path = f.path+'/'+f.agent.id;
  const studio = await response<AgentStudio>(await f.request(f.admin,path),200);
  const base = {name:studio.name,description:studio.description,instructions:studio.instructions,enabled:true,version:studio.version};
  const action = {url:'http://ai-fixture:8058/action-unavailable',bearerSecret:'depot'};
  await rejected(await f.request(f.admin,path,'PATCH',{...base,contextAction:action}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'PATCH',{
    ...base,contextAction:{...studio.contextAction,bearerSecret:'document'},
  }),400,'INVALID_INPUT');
  const replaced = await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{
    ...base,contextAction:action,secrets:[{name:'depot',value:'new-bearer-fixture-8841'},{name:'document'}],
  }),200);
  assert.deepEqual(replaced.contextAction,{...action,fields:[]});
  assert.doesNotMatch(JSON.stringify(replaced), /new-bearer-fixture-8841|token=2081/);
});

test('Action failure is reported separately and sends no provider request',async t=>{
  const f = await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-unavailable',bearerSecret:'depot'});
  await ask(f);
  assert.deepEqual(await outcome(f),['failed','AI_AGENT_ACTION_UNAVAILABLE',0]);
  assert.deepEqual(await f.calls(),[]);
});

test('A transient context-action failure retries through the agent queue without sending an early model request',async t=>{
  const f = await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-retry/'+randomUUID(),bearerSecret:'depot',
      fields:[{name:'status',path:'$.status'},{name:'echo',path:'$.echo'}]});
  await ask(f);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  const calls = await f.calls();
  assert.equal(calls.length,1);
  assert.doesNotMatch(JSON.stringify(calls), /token=2081/);
  const input = JSON.parse(calls[0]!.body.messages[1]!.content);
  assert.deepEqual(input.source.action,{status:'Работа восстановлена',echo:'…'});
});

test('Rotated credentials still mask old values in issue text and new session history',async t=>{
  const f = await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets);
  const path = f.path+'/'+f.agent.id;
  const studio = await response<AgentStudio>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PATCH',{
    name:studio.name,description:studio.description,instructions:studio.instructions,enabled:true,version:studio.version,
    secrets:[{name:'depot',value:'qa-rotated-token-9528'}],
  }),200);
  await ask(f,' Прежний код '+actionSecret+' и '+actionUnicode);
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  assert.doesNotMatch(JSON.stringify(await f.calls()), /token=2081|накладной/);
});

test('Two hundred rotations of twenty 500-character secrets keep storage bounded and the retired values hidden',async t=>{
  const f=await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets);
  const path=f.path+'/'+f.agent.id;
  const stored=async()=>(await f.db.pool.query<{n:number}>(`SELECT octet_length(ciphertext)::int AS n FROM integration_secrets
    WHERE namespace='ai-agents.named-secrets' AND reference=$1`,[f.agent.id])).rows[0]!.n;
  let studio=await response<AgentStudio>(await f.request(f.admin,path),200);
  for (let round=0;round<200;round++) {
    const secrets=Array.from({length:20},(_,index)=>({name:'s'+index,
      value:('r'+round+'v'+index+'-').padEnd(500,String.fromCharCode(97+(round+index)%26)+'Ж9')}));
    studio=await response<AgentStudio>(await f.request(f.admin,path,'PATCH',{name:studio.name,description:studio.description,
      instructions:studio.instructions,enabled:true,version:studio.version,secrets}),200);
    const bytes=await stored();
    assert.ok(bytes<32_000,'stored secrets grew to '+bytes+' bytes at rotation '+round);
  }
  await ask(f,' Прежний ключ '+('r150v3-').padEnd(500,String.fromCharCode(97+153%26)+'Ж9')+' и '+('r199v4-').padEnd(500,String.fromCharCode(97+203%26)+'Ж9'));
  assert.deepEqual(await outcome(f),['succeeded',null,1]);
  assert.doesNotMatch(JSON.stringify(await f.calls()),/r199v4-/);
});

test('Rotation during an in-flight action fences a result from the old profile before any model request',async t=>{
  const id = randomUUID();
  const f = await agentFixture(t,'instruction-common','Сверь поставку.',actionSecrets,10,
    {url:'http://ai-fixture:8058/action-slow/'+id,bearerSecret:'depot'});
  await ask(f);
  await eventually(async()=>response<{started:boolean}>(await fetch('http://ai-fixture:8058/action-state/'+id),200),
    state=>state.started);
  const path = f.path+'/'+f.agent.id;
  const studio = await response<AgentStudio>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PATCH',{
    name:studio.name,description:studio.description,instructions:studio.instructions,enabled:true,version:studio.version,
    secrets:[{name:'depot',value:'qa-rotated-token-9528'}],
  }),200);
  assert.deepEqual(await outcome(f),['failed','AI_CONTEXT_CHANGED',0]);
  assert.deepEqual(await f.calls(),[]);
});

test('Built-in agents use the shared AI budget and cannot execute an invented session',async t=>{
  const f=await agentFixture(t);
  const {agent,path,issue}=f;
  await rejected(await f.request(f.viewer,path+'/'+agent.id+'/sessions','POST',{issueId:issue.id,prompt:'Проверить склад.'}),403,'FORBIDDEN');
  await rejected(await f.request(f.member,'/ai/jobs','POST',{feature:'agent',sessionId:randomUUID(),version:1}),404,'NOT_FOUND');
  const initial=await response<AgentSession>(await f.request(f.member,path+'/'+agent.id+'/sessions','POST',{
    issueId:issue.id,prompt:'Проверить окно закрытия склада.',language:'ru',
  }),201);
  const session=await eventually(async()=>response<AgentSession>(await f.request(f.member,f.sessions+'/'+initial.id),200),
    value=>!['queued','running'].includes(value.state));
  assert.equal(session.state,'succeeded',JSON.stringify(session));
  assert.match(session.messages.at(-1)?.text??'',/Согласованный черновик/u);
  await rejected(await f.request(f.viewer,'/ai/agent-sessions/'+initial.id),404,'NOT_FOUND');
  const usage=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  assert.equal(usage.user.credits,1);
  const calls=await f.calls();
  assert.equal(calls.length,1);
  assert.match(JSON.stringify(calls),/закрытия склада/u);
});

test('Changing the assignee and mentioning a built-in agent both answer in the issue without reading restricted comments',async t=>{
  const f=await agentFixture(t);
  await response(await f.request(f.admin,f.comments,'POST',{body:'Закрытая ставка перевозчика',visibility:{type:'internal'}}),201);
  await response(await f.request(f.member,'/issues/'+f.issue.key,'PATCH',{assigneeId:f.agent.accountId}),200);
  const read=async()=>response<Page<IssueComment>>(await f.request(f.member,f.comments),200);
  const isAgent=(item:IssueComment)=>item.authorId===f.agent.accountId;
  const first=await eventually(read,page=>page.items.filter(isAgent).length===1);
  assert.match(first.items.find(isAgent)?.body??'',/Согласованный черновик/u);
  await response(await f.request(f.member,f.comments,'POST',{body:{
    type:'doc',version:1,content:[{type:'paragraph',content:[
      {type:'mention',attrs:{id:f.agent.accountId}},{type:'text',text:' Проверь время закрытия склада.'},
    ]}],
  }}),201);
  await eventually(read,page=>page.items.filter(isAgent).length===2);
  const calls=await f.calls();
  assert.equal(calls.length,2);
  assert.match(JSON.stringify(calls[1]),/Проверь время закрытия склада/u);
  assert.doesNotMatch(JSON.stringify(calls),/Закрытая ставка перевозчика/u);
});

test('Revoking the original token while the provider responds prevents a built-in agent from posting',async t=>{
  const f=await agentFixture(t,'slow');
  const token=await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Назначение задач',scopes:['read','write'],
  }),201);
  const assignment=await fetch(f.base+'/issues/'+f.issue.key,{
    method:'PATCH',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:JSON.stringify({assigneeId:f.agent.accountId}),
  });
  await response(assignment,200);
  await eventually(f.calls,items=>items.length===1);
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=now() WHERE id=$1',[token.id]);
  const sessions=await eventually(async()=>response<Page<AgentSession>>(await f.request(f.member,f.sessions),200),
    value=>value.items[0]?.state==='failed');
  assert.equal(sessions.items.length,1);
  const comments=await response<Page<IssueComment>>(await f.request(f.member,f.comments),200);
  assert.deepEqual(comments.items,[]);
});

test('A private mention loses its session when the requester loses the comment audience mid-job',async t=>{
  const f=await agentFixture(t,'slow');
  await response(await f.request(f.member,f.comments,'POST',{visibility:{type:'role',id:'member'},body:{
    type:'doc',version:1,content:[{type:'paragraph',content:[
      {type:'mention',attrs:{id:f.agent.accountId}},{type:'text',text:' Стоимость приёмки вне графика — 67 единиц.'},
    ]}],
  }}),201);
  const running=await eventually(async()=>response<Page<AgentSession>>(await f.request(f.member,f.sessions),200),
    value=>value.items[0]?.state==='running');
  assert.match(JSON.stringify(await eventually(f.calls,items=>items.length===1)),/67 единиц/u);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const absent=await response(await f.request(f.member,f.sessions+'/'+randomUUID()),404);
  assert.deepEqual(await response(await f.request(f.member,f.sessions+'/'+running.items[0]!.id),404),absent);
  assert.deepEqual((await response<Page<AgentSession>>(await f.request(f.member,f.sessions),200)).items,[]);
  await eventually(async()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string}>('SELECT state FROM ai_agent_sessions WHERE id=$1',[running.items[0]!.id]);
    return row?.state;
  },state=>state==='failed');
  assert.deepEqual((await response<Page<IssueComment>>(await f.request(f.member,f.comments),200)).items,[]);
});

test('Nested automation resumes after an AI provider retry and interpolates agentResponse once',async t=>{
  const f=await agentFixture(t,'retry');
  const rules='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,rules,'POST',{
    name:'Сверка доставки агентом',trigger:{kind:'manual'},steps:[
      {kind:'comment',body:'Обработка запущена.'},
      {kind:'if',condition:{kind:'field',field:'summary',operator:'contains',value:'выходные'}},
      {kind:'extension',parent:1,lane:'then',name:'ai-agents.assign',config:{agentId:f.agent.id,prompt:'Подготовь сообщение для ответственного.'}},
      {kind:'comment',parent:1,lane:'then',body:'Итог проверки: {{agentResponse}}'},
      {kind:'comment',parent:1,lane:'else',body:'Обработка пропущена.'},
      {kind:'comment',body:'Готово.'},
    ],
  }),201);
  const {id}=await response<{id:string}>(await f.request(f.member,'/issues/'+f.issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  const runs=await eventually(async()=>response<Page<AutomationRun>>(await f.request(f.admin,rules+'/'+rule.id+'/runs'),200),
    value=>value.items.some(run=>run.id===id && run.status!=='queued'));
  assert.equal(runs.items[0]?.status,'success',JSON.stringify(runs.items));
  const comments=await response<Page<IssueComment>>(await f.request(f.member,f.comments),200);
  assert.deepEqual(comments.items.map(comment=>comment.body).sort(),[
    'Готово.',
    'Итог проверки: Согласованный черновик. Проверьте детали перед сохранением.',
    'Обработка запущена.',
  ]);
  assert.equal((await f.calls()).length,2);
});
