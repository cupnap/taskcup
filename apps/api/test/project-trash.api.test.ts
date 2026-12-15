import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {ProjectTrashCleanup} from '../src/modules/issue-ops';
import {issueFixture,rejected,response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const cleanup = f.app.get(ProjectTrashCleanup);
  await cleanup.onModuleDestroy();
  const operator = await f.user('Администратор площадки');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[operator.id]);
  return {...f,cleanup,operator,trash:'/projects/'+f.main.id+'/trash'};
}

async function createIssue(f: Fixture) {
  return response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовить склад к инвентаризации'}),201);
}

test('schema verifies the deletion action of every FK transitively referencing projects or issues', async t => {
  const {db} = await fixture(t);
  const {rows} = await db.pool.query<{edge:string;action:string}>(`WITH RECURSIVE related(id) AS (
    SELECT unnest(ARRAY['projects'::regclass::oid,'issues'::regclass::oid])
    UNION
    SELECT fk.conrelid FROM pg_constraint fk JOIN related parent ON parent.id=fk.confrelid WHERE fk.contype='f'
  )
  SELECT format('%s.%s -> %s',fk.conrelid::regclass,fk.conname,fk.confrelid::regclass) AS edge,
    fk.confdeltype AS action FROM pg_constraint fk JOIN related parent ON parent.id=fk.confrelid
    WHERE fk.contype='f' AND fk.confdeltype NOT IN ('c','n') ORDER BY edge`);
  const explicitCleanup: Record<string,string> = {
    'demo_visits.demo_visits_project_id_fkey -> projects':
      'Demo cleanup deletes the visit before its project; visitors cannot trash projects, so any other deletion of a live demo project must fail.',
    'automation_rotation.automation_rotation_rule_id_fkey -> automation_rules':
      'purge_project_automation deletes round-robin state before project rules cascade.',
    'automation_runs.automation_runs_rule_id_fkey -> automation_rules':
      'Project deletion removes the runs of owned rules, including runs without a trigger project.',
    'issue_types.issue_types_catalogue_id_fkey -> issue_type_catalogue':
      'The team projection trigger keeps team types in their owning project, whose projected types cascade.',
    'issues.issues_project_id_type_id_fkey -> issue_types':
      'The purge removes issue batches before their types can cascade from the project.',
    'issues.issues_project_id_status_id_fkey -> issue_statuses':
      'The purge removes issue batches before their statuses can cascade from the project.',
    'issues.issues_project_id_security_level_id_fkey -> permission_levels':
      'The purge removes issue batches before their security levels can cascade from the project.',
    'site_export_project_import_workspace.site_export_project_import_workspace_job_id_fkey -> site_export_project_imports':
      'The deferred constraint protects a staged import. The project cascades to both its import lane and its workspace.',
  };
  assert.deepEqual(rows.filter(({edge})=>!Object.hasOwn(explicitCleanup,edge)),[],
    'Add CASCADE, SET NULL, or tested cleanup for every new unsafe foreign key');
});

test('a purge with automation rotation and populated integrations deletes project-owned data', async t => {
  const f = await fixture(t);
  const issue = await createIssue(f);
  const live = await f.project('ACTIVE');
  const liveIssue = await response<Issue>(await f.request(f.admin,'/projects/'+live.id+'/issues','POST',
    {title:'Сверить заявки соседнего склада'}),201);
  const {rows:[data]} = await f.db.pool.query<{
    rule: string; webhook: string; delivery: string; filter: string; attachment: string;
    handler: string; digest: string; audit: string; mcp: string; repository: string; commit: string; conversation: string;
  }>(`WITH rule AS (
    INSERT INTO automation_rules(project_id,name,enabled,actor_id,owner_id,notify_on_error,project_ids,trigger,steps)
    VALUES($1,'Назначить кладовщика по кругу',false,$3,$3,false,ARRAY[$1::uuid],'{"kind":"events","events":["issue.created"]}',
      jsonb_build_array(jsonb_build_object('kind','assign','mode','roundRobin','users',ARRAY[$3::uuid])))
    RETURNING id
  ), rotation AS (
    INSERT INTO automation_rotation(rule_id,step,last_user) SELECT id,0,$3 FROM rule
  ), runs AS (
    INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status)
      SELECT id,1,'Расписание',NULL,'success' FROM rule
  ), webhook AS (
    INSERT INTO webhook_subscriptions(project_id,owner_id,actor_id,name,url,events,state)
      VALUES($1,$3,$3,'Складская интеграция','https://webhook.example.test/events',ARRAY['issue.created'],'disabled') RETURNING id
  ), delivery AS (
    INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,targets,issue_ids,status)
      SELECT id,gen_random_uuid(),'issue.created',now(),$1,'[]',ARRAY[$2::uuid],'delivered' FROM webhook RETURNING id
  ), webhook_attempt AS (
    INSERT INTO webhook_attempts(delivery_id,number,response_code,request_body)
      SELECT id,1,204,'{"title":"Сверка остатков"}' FROM delivery
  ), filter AS (
    INSERT INTO query_saved_filters(owner_id,name,q,share_kind,project_id)
      VALUES($3,'Заявки на поставку','project = SHIP','project',$1) RETURNING id
  ), favorite AS (
    INSERT INTO query_filter_preferences(filter_id,user_id,favorite) SELECT id,$3,true FROM filter
  ), attachment AS (
    INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
      VALUES(gen_random_uuid(),$2,$3,'Акт сверки.txt','text/plain',30,false) RETURNING id
  ), worklog AS (
    INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment)
      VALUES($2,$3,3600,now(),'Проверены первые два стеллажа')
  ), handler AS (
    INSERT INTO mail_inbox_handlers(project_id,host,port,username,address,folder,error_folder,interval_seconds,
      enabled,create_issue,comment_on_reply,unknown_sender,require_authentication,sender_limit_per_hour)
      VALUES($1,'imap.example.test',993,'warehouse','warehouse@example.test','INBOX','Taskcup Errors',60,false,true,true,'reject',false,10)
      RETURNING id,inbox_version
  ), receipt AS (
    INSERT INTO mail_inbox_receipts(handler_id,inbox_version,uid_validity,uid,status)
      SELECT id,inbox_version,'37',2,'success' FROM handler
  ), mail_log AS (
    INSERT INTO mail_inbox_logs(handler_id,kind,status,code,issue_id)
      SELECT id,'message','success','MAIL_CREATED',$2 FROM handler
  ), digest AS (
    INSERT INTO mail_delivery(user_id,issue_id,state) VALUES($3,$2,'sent') RETURNING id
  ), connection AS (
    INSERT INTO vcs_connections(name,provider,base_url) VALUES('Склад','gitlab','https://git.example.test') RETURNING id
  ), repository AS (
    INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
      SELECT id,'42','Сверка','ops/inventory','https://git.example.test/ops/inventory' FROM connection RETURNING id
  ), repository_projects AS (
    INSERT INTO vcs_repository_projects(project_id,repository_id) SELECT $1,id FROM repository UNION ALL SELECT $4,id FROM repository
  ), vcs_commit AS (
    INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at)
      SELECT id,'commit','dc4c0de','SHIP-1 Проверка накладной','https://git.example.test/ops/inventory/commit/dc4c0de',now()
      FROM repository RETURNING id
  ), commit_link AS (
    INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      SELECT $2,id,'commit',$1 FROM vcs_commit
  ), installation AS (
    INSERT INTO chat_installations(provider,name,app_id,client_id) VALUES('slack','Склад','AWAREHOUSE','251.867') RETURNING id
  ), conversation AS (
    INSERT INTO chat_conversations(installation_id,external_id,name)
      SELECT id,'CWAREHOUSE','Чат склада' FROM installation RETURNING id
  ), channel AS (
    INSERT INTO chat_project_channels(project_id,conversation_id) SELECT $1,id FROM conversation UNION ALL SELECT $4,id FROM conversation
  ), subscription AS (
    INSERT INTO chat_subscriptions(project_id,conversation_id,owner_id,query,events)
      SELECT $1,id,$3,'',ARRAY['issue.created'] FROM conversation RETURNING id,conversation_id
  ), chat_job AS (
    INSERT INTO chat_deliveries(source_key,kind,conversation_id,subscription_id,project_id,issue_id,state)
      SELECT 'warehouse-receipt','channel',conversation_id,id,$1,$2,'sent' FROM subscription
  ), mcp AS (
    INSERT INTO mcp_sessions(id,owner_id,credential,version,expires_at)
      VALUES(gen_random_uuid(),$3,gen_random_uuid(),'2025-11-25',now()+interval '1 hour') RETURNING id
  ), audit AS (
    INSERT INTO audit_entries(actor_id,via,credential_id,project_id,object_id,action,method,route,user_agent)
      SELECT $3,'mcp',id,$1,$2,'issue.edit','POST','/mcp','warehouse-fixture' FROM mcp RETURNING id
  ), mcp_client AS (
    INSERT INTO mcp_audit_clients(entry_id,client_name) SELECT id,'Терминал склада' FROM audit
  )
  SELECT rule.id AS rule,webhook.id AS webhook,delivery.id AS delivery,filter.id AS filter,attachment.id AS attachment,
    handler.id AS handler,digest.id AS digest,audit.id AS audit,mcp.id AS mcp,repository.id AS repository,vcs_commit.id AS commit,
    conversation.id AS conversation FROM rule,webhook,delivery,filter,attachment,handler,digest,audit,mcp,repository,vcs_commit,conversation`,
  [f.main.id,issue.id,f.admin.id,live.id]);
  assert.ok(data);
  const {rows:[sprint]} = await f.db.pool.query<{id:string}>(`INSERT INTO board_sprints(project_id,board_id,name)
    SELECT project_id,id,'Поздняя осенняя поставка' FROM boards WHERE project_id=$1 AND kind='scrum' RETURNING id`,[f.main.id]);
  assert.ok(sprint);
  const {rowCount:linked} = await f.db.pool.query(
    'UPDATE issues SET board_sprint_id=$1 WHERE id=ANY($2::uuid[])',[sprint.id,[issue.id,liveIssue.id]]);
  assert.equal(linked,2);
  await rejected(await f.request(f.admin,f.trash,'POST',{}),403,'FORBIDDEN');
  await response(await f.request(f.operator,f.trash,'POST',{}),204);
  await rejected(await f.request(f.operator,'/issues/'+issue.key),404,'NOT_FOUND');
  await rejected(await f.request(f.operator,f.trash+'/purge','POST',{confirm:false}),400,'INVALID_INPUT');
  await response(await f.request(f.operator,f.trash+'/purge','POST',{confirm:true}),204);
  await f.db.pool.query(`WITH lane AS (
    INSERT INTO site_export_project_lanes(project_id) VALUES($1) RETURNING project_id
  ), job AS (
    INSERT INTO site_export_project_imports(project_id,actor_id,credential,fingerprint,revision,workflow,
      configuration_entry,state,event,moves,total)
    SELECT project_id,$2,'{}',repeat('a',64),repeat('b',64),'{}','{}','failed','{}','[]',0
    FROM lane RETURNING id,project_id
  )
  INSERT INTO site_export_project_import_workspace(project_id,job_id,saved_workflow,saved_counter)
  SELECT project_id,id,'{}',0 FROM job`,[f.main.id,f.admin.id]);
  await assert.rejects(f.db.pool.query('DELETE FROM site_export_project_imports WHERE project_id=$1',[f.main.id]),
    {code:'23503',constraint:'site_export_project_import_workspace_job_id_fkey'});
  assert.equal(await f.cleanup.purge(),1000);
  const {rows:[stored]} = await f.db.pool.query<Record<string,boolean>>(`SELECT
    EXISTS(SELECT FROM projects WHERE id=$1) AS project,
    EXISTS(SELECT FROM issues WHERE id=$2) AS issue,
    EXISTS(SELECT FROM automation_rules WHERE id=$3) AS rule,
    EXISTS(SELECT FROM automation_rotation WHERE rule_id=$3) AS rotation,
    EXISTS(SELECT FROM automation_runs WHERE rule_id=$3) AS run,
    EXISTS(SELECT FROM webhook_subscriptions WHERE id=$4) AS webhook,
    EXISTS(SELECT FROM webhook_deliveries WHERE id=$5) AS delivery,
    EXISTS(SELECT FROM webhook_attempts WHERE delivery_id=$5) AS attempt,
    EXISTS(SELECT FROM query_saved_filters WHERE id=$6) AS filter,
    EXISTS(SELECT FROM query_filter_preferences WHERE filter_id=$6) AS favorite,
    EXISTS(SELECT FROM issue_attachments WHERE id=$7) AS attachment,
    EXISTS(SELECT FROM worklog_entries WHERE issue_id=$2) AS worklog,
    EXISTS(SELECT FROM mail_inbox_handlers WHERE id=$8) AS handler,
    EXISTS(SELECT FROM mail_inbox_receipts WHERE handler_id=$8) AS receipt,
    EXISTS(SELECT FROM mail_inbox_logs WHERE handler_id=$8) AS mail_log,
    EXISTS(SELECT FROM mail_delivery WHERE id=$9) AS digest,
    EXISTS(SELECT FROM audit_entries WHERE id=$10) AS mcp_audit,
    EXISTS(SELECT FROM mcp_audit_clients WHERE entry_id=$10) AS mcp_audit_client,
    EXISTS(SELECT FROM vcs_repository_projects WHERE project_id=$1) AS repository_project,
    EXISTS(SELECT FROM vcs_issue_links WHERE issue_id=$2) AS commit_link,
    EXISTS(SELECT FROM chat_subscriptions WHERE project_id=$1) AS chat_subscription,
    EXISTS(SELECT FROM chat_project_channels WHERE project_id=$1) AS chat_channel,
    EXISTS(SELECT FROM chat_deliveries WHERE project_id=$1) AS chat_delivery,
    EXISTS(SELECT FROM boards WHERE project_id=$1) AS board,
    EXISTS(SELECT FROM board_sprint_history WHERE sprint_id=$11 AND issue_id=$2) AS sprint_history,
    EXISTS(SELECT FROM site_export_project_imports WHERE project_id=$1) AS project_import,
    EXISTS(SELECT FROM site_export_project_import_workspace WHERE project_id=$1) AS import_workspace`,
    [f.main.id,issue.id,data.rule,data.webhook,data.delivery,data.filter,data.attachment,data.handler,data.digest,data.audit,sprint.id]);
  assert.deepEqual(Object.keys(stored!).filter(key=>stored![key]),[]);
  const {rows:[shared]} = await f.db.pool.query<Record<string,boolean>>(`SELECT
    EXISTS(SELECT FROM projects WHERE id=$1) AS project,
    EXISTS(SELECT FROM vcs_repository_projects WHERE project_id=$1 AND repository_id=$2) AS repository,
    EXISTS(SELECT FROM vcs_items WHERE id=$3) AS commit,
    EXISTS(SELECT FROM chat_project_channels WHERE project_id=$1 AND conversation_id=$4) AS chat,
    EXISTS(SELECT FROM mcp_sessions WHERE id=$5) AS mcp,
    EXISTS(SELECT FROM board_sprints WHERE id=$6 AND board_id IS NULL) AS detached_sprint,
    EXISTS(SELECT FROM board_sprint_history WHERE sprint_id=$6 AND issue_id=$7 AND project_id=$1) AS live_sprint_history`,
    [live.id,data.repository,data.commit,data.conversation,data.mcp,sprint.id,liveIssue.id]);
  assert.ok(Object.values(shared!).every(Boolean));
  const {rows:events} = await f.db.pool.query<{type:string}>(`SELECT type FROM outbox_events
    WHERE (type='project.purged' AND payload->>'projectId'=$1) OR type='issue-ops.trash.purged' ORDER BY type`,[f.main.id]);
  assert.deepEqual(events.map(event=>event.type),['issue-ops.trash.purged','project.purged']);
});

test('a failed purge rolls back its issue batch, defers that project, and lets the next purge finish', async t => {
  const f = await fixture(t);
  const next = await f.project('DOCK');
  const issue = await createIssue(f);
  const attachment = randomUUID();
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES($1,$2,$3,'Чертёж.txt','text/plain',33,false)`,[attachment,issue.id,f.admin.id]);
  await f.db.pool.query('CREATE TABLE project_purge_test_blocker(project_id uuid REFERENCES projects)');
  await f.db.pool.query('INSERT INTO project_purge_test_blocker VALUES($1)',[f.main.id]);
  await f.db.pool.query(`UPDATE projects SET trashed_at=statement_timestamp()-interval '62 days'+
    CASE WHEN id=$2 THEN interval '1 day' ELSE interval '0' END WHERE id=ANY($1::uuid[])`,[[f.main.id,next.id],next.id]);
  await assert.doesNotReject(f.cleanup.purge());
  const {rows:[marked]} = await f.db.pool.query<{failed:boolean;deferred:boolean}>(`SELECT
    trash_purge_failed_at IS NOT NULL AS failed,trash_purge_retry_at>clock_timestamp() AS deferred FROM projects WHERE id=$1`,[f.main.id]);
  assert.deepEqual(marked,{failed:true,deferred:true});
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE id=$1',[issue.id])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments WHERE id=$1',[attachment])).rowCount,1);
  assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE type='issue-ops.trash.purged'")).rowCount,0);
  assert.equal(await f.cleanup.purge(),1000);
  assert.equal(await f.cleanup.purge(),0);
  assert.equal((await f.db.pool.query('SELECT FROM projects WHERE id=$1',[next.id])).rowCount,0);
  await f.db.pool.query('DELETE FROM project_purge_test_blocker WHERE project_id=$1',[f.main.id]);
  await f.db.pool.query('UPDATE projects SET trash_purge_retry_at=statement_timestamp() WHERE id=$1',[f.main.id]);
  assert.equal(await f.cleanup.purge(),1000);
  assert.equal((await f.db.pool.query('SELECT FROM projects WHERE id=$1',[f.main.id])).rowCount,0);
  assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE type='issue-ops.trash.purged'")).rowCount,1);
});
