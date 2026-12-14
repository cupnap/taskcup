import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AutomationRule, AutomationStep, Board, Issue, IssueAttachment, IssueComment, IssueLink, Page, ReleaseVersion, Sprint, Worklog} from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {subscribe, until, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const action = (name: string, config: Record<string,string> = {}): AutomationStep =>
  ({kind:'extension', name:'automation.'+name, config});
const rulesPath = (f: Fixture) => '/projects/'+f.main.id+'/automation/rules';
const newIssue = (f: Fixture, title: string) =>
  f.request(f.member,f.list,'POST',{title}).then(r => response<Issue>(r,201));
const card = (issue: Issue) => '/issues/'+issue.key;
const ruleInput = (steps: AutomationStep[]) => ({name:'Проверка автоматизации',trigger:{kind:'manual'},steps});
const save = (f: Fixture, ...steps: AutomationStep[]) =>
  f.request(f.admin,rulesPath(f),'POST',ruleInput(steps)).then(r => response<AutomationRule>(r,201));

async function queue(f: Fixture, rule: AutomationRule, issue: Issue) {
  return response<{id:string}>(await f.request(f.member,card(issue)+'/automation/rules/'+rule.id+'/run','POST',{}),202);
}

async function execute(f: Fixture, rule: AutomationRule, issue: Issue, expected = {status:'success',code:null as string|null}) {
  const run = await queue(f,rule,issue);
  assert.equal(await f.app.get(AutomationWorker).tick(),true);
  const {rows:[result]} = await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[run.id]);
  assert.deepEqual(result,expected);
}

test('automation clones into the workflow’s first status and exposes createdIssue while link actions enforce scope',async t => {
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await newIssue(f,'Документы перевозчика');
  const peer=await newIssue(f,'Таможенное оформление');
  const choices=await response<{id:string}[]>(await f.request(f.admin,card(issue)+'/transitions'),200);
  const next=choices.find(choice=>choice.id!==issue.statusId)!;
  await response(await f.request(f.admin,card(issue),'PATCH',{statusId:next.id}),200);
  const clone=await save(f,action('clone',{title:'Копия: {{issue.summary}}'}),
    {kind:'branch',relation:'created'},{kind:'comment',parent:1,body:'Оригинал: {{triggerIssue.key}}'});
  await execute(f,clone,issue);
  const {rows:[copy]}=await f.db.pool.query<{id:string;title:string;statusId:string}>(
    'SELECT id,title,status_id AS "statusId" FROM issues WHERE project_id=$1 AND id NOT IN ($2,$3)',[f.main.id,issue.id,peer.id]);
  assert.equal(copy?.title,'Копия: Документы перевозчика');
  assert.equal(copy?.statusId,issue.statusId);
  assert.equal((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[copy!.id])).rows[0]?.body,'Оригинал: '+issue.key);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS count FROM issue_links')).rows[0]?.count,0);

  await execute(f,await save(f,action('link',{type:'blocks',targetKey:peer.key})),issue);
  const {items:[link]}=await response<Page<IssueLink>>(await f.request(f.member,card(issue)+'/links'),200);
  assert.equal(link?.issue.key,peer.key);
  await execute(f,await save(f,action('delete-link',{type:'blocks',targetKey:peer.key})),issue);
  assert.deepEqual((await response<Page<IssueLink>>(await f.request(f.member,card(issue)+'/links'),200)).items,[]);

  const other=await f.project('STOCK');
  const away=await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Отгрузка стекла'}),201);
  const denied=await save(f,action('link',{type:'relates',targetKey:away.key}));
  const missing=await save(f,action('link',{type:'relates',targetKey:'STOCK-999'}));
  for (const rule of [denied,missing]) await execute(f,rule,issue,{status:'failed',code:'NOT_FOUND'});
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('delete-link',{linkId:'не UUID'})])),400,'INVALID_INPUT');

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const global=await response<AutomationRule>(await f.request(f.admin,'/admin/automation/rules','POST',{
    ...ruleInput([action('clone',{projectId:other.id,title:'Копия на складе'})]),scope:{kind:'projects',projectIds:[f.main.id,other.id]},
  }),201);
  await execute(f,global,issue);
  const {items:copies}=await response<Page<Issue>>(await f.request(f.admin,'/projects/'+other.id+'/issues'),200);
  assert.ok(copies.some(item=>item.title==='Копия на складе'));

  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Коммерческая тайна',principals:['user:'+f.admin.id],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,peer.id]);
  const delegated=await response<AutomationRule>(await f.request(f.admin,rulesPath(f),'POST',{
    ...ruleInput([action('link',{targetKey:peer.key,type:'relates'})]),ownerId:f.member.id,
  }),201);
  await execute(f,delegated,issue,{status:'failed',code:'NOT_FOUND'});
});

test('work time and watchers use domain writes; disabled rules and late failures never leave partial state',async t => {
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const issue=await newIssue(f,'Проверка доставки по сменам');
  const work=action('log-work',{duration:'1h 30m',startedAt:'2026-11-24T09:40:00+02:00',comment:'Проверить {{issue.summary}}'});
  const watch=action('manage-watcher',{operation:'add',userId:f.viewer.id});
  const rule=await save(f,work,watch);
  await execute(f,rule,issue);
  const {items:[entry]}=await response<Page<Worklog>>(await f.request(f.viewer,card(issue)+'/worklogs'),200);
  assert.equal(entry?.seconds,5400);
  assert.equal(entry?.comment,'Проверить Проверка доставки по сменам');
  const watching=async () => (await response<{watching:boolean}>(await f.request(f.viewer,card(issue)+'/watchers'),200)).watching;
  assert.equal(await watching(),true);
  const unwatch=action('manage-watcher',{operation:'remove',userId:f.viewer.id});
  await execute(f,await save(f,unwatch),issue);
  assert.equal(await watching(),false);

  const disabled=await queue(f,rule,issue);
  await response(await f.request(f.admin,rulesPath(f)+'/'+rule.id,'PUT',{...ruleInput(rule.steps),version:rule.version,enabled:false}),200);
  await worker.tick();
  assert.equal((await f.db.pool.query('SELECT code FROM automation_runs WHERE id=$1',[disabled.id])).rows[0]?.code,'RULE_CHANGED');
  await execute(f,await save(f,work,watch,action('delete-comment',{commentId:randomUUID()})),issue,{status:'failed',code:'NOT_FOUND'});
  assert.equal(await watching(),false);
  assert.equal((await response<Page<Worklog>>(await f.request(f.viewer,card(issue)+'/worklogs'),200)).items.length,1);
  const audit=await f.db.pool.query("SELECT actor_id FROM audit_entries WHERE action='issue-extras.watchers.manage' AND object_id=$1",[issue.id]);
  assert.deepEqual(audit.rows.map(row=>row.actor_id),[f.admin.id,f.admin.id]);
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('manage-watcher',{operation:'change',userId:f.viewer.id})])),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('log-work',{duration:'0'})])),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,rulesPath(f),'POST',ruleInput([work])),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider,rulesPath(f)+'/'+rule.id),404,'NOT_FOUND');
});

test('automation edits a comment and deletes a comment, matching attachments and the current work item',async t => {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await newIssue(f,'Чертёж для пересмотра');
  const hook=await webhookReceiver(t,request=>request.reply.writeHead(204).end());
  await subscribe(f,hook.url,{events:['issue.attachment.deleted']});
  const comment=await response<IssueComment>(await f.request(f.member,card(issue)+'/comments','POST',{body:'Первая редакция'}),201);
  await execute(f,await save(f,action('edit-comment',{commentId:'first',body:'Проверено: {{issue.summary}}'})),issue);
  const updated=await response<IssueComment>(await f.request(f.member,card(issue)+'/comments/'+comment.id),200);
  assert.equal(updated.body,'Проверено: Чертёж для пересмотра');
  assert.equal(updated.version,comment.version+1);
  await execute(f,await save(f,action('delete-comment',{commentId:comment.id})),issue);
  await rejected(await f.request(f.member,card(issue)+'/comments/'+comment.id),404,'NOT_FOUND');

  async function attach(name: string) {
    const body=new FormData();
    body.set('file',new Blob(['Эскиз обновлённого изделия']),name);
    return response<IssueAttachment>(await fetch(f.base+card(issue)+'/attachments',{method:'POST',body,
      headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'}}),201);
  }
  const [draft,oldDraft,final]=[await attach('черновик-3.txt'),await attach('черновик-2.txt'),await attach('согласовано.txt')];
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('delete-attachment',{pattern:'(a+)+'})])),400,'INVALID_INPUT');
  await execute(f,await save(f,{kind:'condition',condition:{kind:'attachments',resource:'attachments',present:true}},
    action('delete-attachment',{pattern:'^черновик-[0-9]+[.]txt$'})),issue);
  await rejected(await f.request(f.member,card(issue)+'/attachments/'+draft.id),404,'NOT_FOUND');
  await rejected(await f.request(f.member,card(issue)+'/attachments/'+oldDraft.id),404,'NOT_FOUND');
  const {rows:removals}=await f.db.pool.query<{ids:string[]}>(
    `SELECT payload->'attachmentIds' AS ids FROM outbox_events WHERE type='issue.attachment.deleted' AND payload->>'issueId'=$1`,[issue.id],
  );
  assert.deepEqual(removals,[{ids:[draft.id,oldDraft.id].sort()}]);
  const delivered=await until(()=>hook.requests[0]?.body,'attachment deletion webhook');
  const object=delivered.objects[0];
  assert.equal(object?.kind,'issue');
  assert.deepEqual(object.attachments?.map(item=>item.id).sort(),[draft.id,oldDraft.id].sort());
  assert.doesNotMatch(JSON.stringify(delivered),/черновик/);
  const attachments=await response<Page<IssueAttachment>>(await f.request(f.member,card(issue)+'/attachments'),200);
  assert.deepEqual(attachments.items.map(a=>a.id),[final.id]);
  await execute(f,await save(f,action('delete-issue')),issue);
  await rejected(await f.request(f.member,card(issue)),404,'NOT_FOUND');
  assert.ok((await f.db.pool.query('SELECT deleted_at FROM issues WHERE id=$1',[issue.id])).rows[0]?.deleted_at);
});

test('creates a planned sprint and creates, releases and unreleases a version in the active project',async t => {
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await newIssue(f,'Новый цикл комплектации');
  const project='/projects/'+f.main.id;
  const board=await response<Board>(await f.request(f.admin,project+'/boards','POST',{name:'Комплектация',kind:'scrum'}),201);
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('create-version',{name:'Июнь',releaseDate:'вчера'})])),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([
    action('create-version',{name:'Старая поставка',startDate:'2026-11-29',releaseDate:'2026-11-28'}),
  ])),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,rulesPath(f),'POST',ruleInput([action('create-sprint',{boardId:board.id,name:'Без даты конца',startDate:'2026-11-22'})])),400,'INVALID_INPUT');
  await execute(f,await save(f,action('create-version',{name:'Ноябрьская поставка',startDate:'2026-11-22'}),
    action('create-sprint',{boardId:board.id,name:'Спринт комплектации',goal:'{{issue.summary}}',
      startDate:'2026-11-22T10:00:00+02:00',endDate:'2026-11-28'})),issue);
  const {items:[version]}=await response<Page<ReleaseVersion>>(await f.request(f.member,project+'/versions'),200);
  const {items:[sprint]}=await response<Page<Sprint>>(await f.request(f.member,'/boards/'+board.id+'/sprints'),200);
  assert.equal(version?.name,'Ноябрьская поставка');
  assert.deepEqual([sprint?.name,sprint?.status,sprint?.goal],['Спринт комплектации','planned','Новый цикл комплектации']);
  assert.equal((await f.db.pool.query("SELECT count(*)::int AS count FROM outbox_events WHERE type='sprint.created' AND payload->>'sprintId'=$1",[sprint!.id])).rows[0]?.count,1);
  await execute(f,await save(f,action('release-version',{releaseDate:'2026-11-28'})),issue);
  assert.equal((await response<ReleaseVersion>(await f.request(f.member,project+'/versions/'+version!.id),200)).released,true);
  await execute(f,await save(f,action('unrelease-version',{versionId:version!.name})),issue);
  assert.equal((await response<ReleaseVersion>(await f.request(f.member,project+'/versions/'+version!.id),200)).released,false);
});
