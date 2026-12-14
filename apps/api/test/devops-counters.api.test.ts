import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';

test('build and deployment counts in TQL follow revisions and link removal',async t=>{
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Сборка шлюза доставки'}),201);
  const other = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить стенд'}),201);
  const {secret} = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Конвейер шлюза',scopes:['write'],
  }),201);
  const record = {kind:'build',provider:'jenkins',pipelineId:'shipping',externalId:'1138',sequence:1,
    displayName:'Проверка шлюза доставки',status:'successful',lastUpdated:new Date().toISOString(),issueKeys:[issue.key]};
  const upload = async (input:unknown) => response(await fetch(f.base+'/projects/'+f.main.id+'/devops/bulk',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({records:[input]}),
  }),202);
  async function matches(predicate:string,keys:string[]) {
    const q = 'project = SHIP AND '+predicate;
    const result = await response<{items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
    assert.deepEqual(result.items.map(row=>row.key),keys);
  }
  await upload(record);
  await matches('development[builds].passing = 1',[issue.key]);
  await matches('development[builds].status IN (passed)',[issue.key]);
  await upload({...record,externalId:'previous',status:'failed'});
  await matches('development[builds].status IN (passed)',[]);
  await matches('development[builds].status IN (passed,failed)',[issue.key]);
  await upload({kind:'build',provider:record.provider,pipelineId:record.pipelineId,externalId:'previous',sequence:2,deleted:true});
  await upload({...record,sequence:2,status:'failed',issueKeys:[other.key]});
  await matches('development[builds].passing > 0',[]);
  await matches('development[builds].failing = 1',[other.key]);
  await matches('development[builds].failed = 1',[other.key]);
  const {kind,provider,pipelineId,externalId} = record;
  await upload({kind,provider,pipelineId,externalId,sequence:3,deleted:true});
  await upload({...record,sequence:2});
  await matches('development[builds].all > 0',[]);
  await upload({...record,kind:'deployment',environment:{id:'prod',name:'Production',type:'production'}});
  await matches('development[deployments].deployed = 1',[issue.key]);
  await matches('development[deployments].successful = 1',[issue.key]);
  await matches('development[deployments].environment IN (production)',[issue.key]);
  await f.db.pool.query('DELETE FROM devops_records WHERE project_id=$1',[f.main.id]);
  await matches('development[deployments].all > 0',[]);
});

test('DevOps retention is versioned, admin-only and expires evidence without accepting an older revision',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings = '/admin/devops-retention';
  await response(await f.request(f.viewer,settings),403);
  const before = await response<{days:number;version:number}>(await f.request(f.admin,settings),200);
  assert.equal(before.days,730);
  await response(await f.request(f.admin,settings,'PUT',{version:before.version,days:0}),400);
  const current = await response<typeof before>(await f.request(f.admin,settings,'PUT',{version:before.version,days:365}),200);
  await response(await f.request(f.admin,settings,'PUT',{version:before.version,days:366}),409);
  assert.equal(current.version,before.version+1);
  assert.ok((await f.db.pool.query(
    "SELECT FROM audit_entries WHERE action='devops.retention.manage' AND method='PUT' AND actor_id=$1",[f.admin.id],
  )).rowCount);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить архив конвейера'}),201);
  const {secret} = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Архив конвейера',scopes:['write'],
  }),201);
  const record = {kind:'build',provider:'jenkins',pipelineId:'shipping',externalId:'archive',sequence:2,
    displayName:'Ранее принятая сборка',status:'successful',lastUpdated:new Date().toISOString(),issueKeys:[issue.key]};
  const upload = async (sequence:number) => response(await fetch(f.base+'/projects/'+f.main.id+'/devops/bulk',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({records:[{...record,sequence}]}),
  }),202);
  await upload(2);
  await f.db.pool.query("UPDATE devops_records SET retained_at=now()-interval '366 days' WHERE external_id='archive'");
  const {DevopsRetention} = await import('../src/modules/devops/retention');
  const worker = f.app.get(DevopsRetention);
  await worker.purge();
  await upload(1);
  assert.deepEqual(await response(await f.request(f.viewer,'/issues/'+issue.key+'/devops'),200),{items:[],nextCursor:null});
  const q = 'project = SHIP AND development[builds].all > 0';
  assert.equal((await response<{count:number}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200)).count,0);
  await f.db.pool.query("UPDATE devops_records SET retained_at=now()-interval '366 days' WHERE external_id='archive'");
  await worker.purge();
  assert.equal((await f.db.pool.query("SELECT FROM devops_records WHERE external_id='archive'")).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM devops_issue_evidence WHERE total<0')).rowCount,0);
});

test('Development keyset pages omit hidden newer records and keep timestamp ties',async t=>{
  const f = await issueFixture(t);
  async function issue(title:string) {
    return response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title}),201);
  }
  const visible = await issue('Запуск для команды доставки');
  const hidden = await issue('Закрытая диагностика терминала');
  const {rows:[level]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Диагностика',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level!.id,hidden.id]);
  const {secret} = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Конвейер терминала',scopes:['write'],
  }),201);
  const endpoint = '/projects/'+f.main.id+'/devops';
  const now = Date.now();
  const records = Array.from({length:12},(_,index)=>({
    kind:'build',provider:'jenkins',pipelineId:'shipping',externalId:'run-'+index,sequence:1,
    displayName:'Запуск '+index,status:'successful',lastUpdated:new Date(now+(index<8 ? 60000 : 0)).toISOString(),
    issueKeys:[(index<8 ? hidden : visible).key],
  }));
  await response(await fetch(f.base+endpoint+'/bulk',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({records}),
  }),202);
  type Page = {items:{id:string;issueKeys:string[]}[];nextCursor:string|null};
  const first = await response<Page>(await f.request(f.viewer,endpoint+'?kind=build&limit=2'),200);
  assert.equal(first.items.length,2);
  assert.ok(first.nextCursor);
  const second = await response<Page>(await f.request(f.viewer,endpoint+'?kind=build&limit=2&cursor='+first.nextCursor),200);
  assert.equal(second.items.length,2);
  assert.equal(second.nextCursor,null);
  const results = [...first.items,...second.items];
  assert.equal(new Set(results.map(item=>item.id)).size,4);
  assert.ok(results.every(item=>item.issueKeys.length===1 && item.issueKeys[0]===visible.key));
});

test('TQL development fields cover branches, pull request states and requested reviews',async t=>{
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Проверить изменения упаковки'}),201);
  await f.db.pool.query(`WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url)
      VALUES('Упаковка','gitlab','https://git.example.test') RETURNING id
    ), repository AS (
      INSERT INTO vcs_repositories(connection_id,external_id,name,path)
      SELECT id,'1000','Упаковка','warehouse/packing' FROM connection RETURNING id
    ), mapping AS (
      INSERT INTO vcs_repository_projects(repository_id,project_id) SELECT id,$1 FROM repository
    ), items AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,status,reviewers,observed_at)
      SELECT id,v.kind,v.external_id,v.title,v.status,v.reviewers::jsonb,now()
      FROM repository CROSS JOIN (VALUES ('branch','feature','Ветка упаковки',NULL,'[]'),
        ('request','81','Улучшить упаковку','open','["Инженер склада"]'),
        ('request','82','Обновить упаковку','merged','[]'),('request','83','Изменить упаковку','declined','[]')) v
        (kind,external_id,title,status,reviewers)
      RETURNING id,kind
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      SELECT $2,id,kind,$1 FROM items`,[f.main.id,issue.id]);
  for (const filter of [
    'development[branches].all = 1 ORDER BY development[branches].all',
    'development[pullrequests].merged = 1','development[pullrequests].declined = 1',
    'development[pullrequests].status IN (merged)',
    'development[reviews].all = 1','development[reviews].open = 1',
  ]) {
    const q = 'project = SHIP AND '+filter;
    const result = await response<{items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),200);
    assert.deepEqual(result.items.map(row=>row.key),[issue.key],filter);
  }
});
