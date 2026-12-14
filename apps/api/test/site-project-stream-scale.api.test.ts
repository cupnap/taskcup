import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  siteProjectImportJobSchema, siteProjectStreamEndSchema, siteProjectStreamHeaderSchema,
  siteProjectStreamRecordSchema, siteProjectUploadSchema,
} from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { issueFixture, response } from './issues-fixture';
import { projectSeedPool } from './site-project-transfer-fixture';

const route = (projectId:string) => '/projects/'+projectId+'/site-export';

test('streamed project round trip carries 50,000 issues, authors, comments, worklogs and history', {timeout:300000}, async t => {
  const f = await issueFixture(t);
  const count = 50000;
  const prefix = 'Проверить накладные и остатки по позициям склада ';
  const seeder = projectSeedPool();
  await seeder.query(`
    INSERT INTO issues(project_id,number,title,description,author_id,assignee_id,type_id,status_id,priority_id)
    SELECT $1,n,$3||n,'Данные журнала поставок.',$2,$4,t.id,s.id,p.id
    FROM generate_series(1,$5::int) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,
  [f.main.id,f.admin.id,prefix,f.member.id,count]).finally(()=>seeder.end());
  await f.db.pool.query('ANALYZE issues');
  await maintenanceTransaction(f.db.pool,async client=>{
    await client.query(`
      INSERT INTO issue_comments(issue_id,author_id,body)
      SELECT id,$2,'Расхождений с накладной нет.' FROM issues WHERE project_id=$1 AND number%10=0;
      `.trim(),[f.main.id,f.member.id]);
    await client.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment)
      SELECT id,$2,900,now(),'Приёмка' FROM issues WHERE project_id=$1 AND number%10=0`,[f.main.id,f.member.id]);
    await client.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      SELECT id,$2,'title','"Принять груз"','"Сверить накладную"' FROM issues WHERE project_id=$1 AND number%10=0`,[f.main.id,f.member.id]);
    await client.query(`
      WITH component AS (
        INSERT INTO project_components(project_id,name,lead_id) VALUES($1,'Приёмка',$2) RETURNING id
      ) INSERT INTO issue_components(project_id,issue_id,component_id)
      SELECT i.project_id,i.id,c.id FROM issues i CROSS JOIN component c WHERE i.project_id=$1 AND i.number%10=0`,[f.main.id,f.member.id]);
    await client.query(`
      WITH version AS (
        INSERT INTO release_versions(project_id,name,position) VALUES($1,'Зимняя поставка',1) RETURNING id
      ) INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i CROSS JOIN version v
      WHERE i.project_id=$1 AND i.number%10=0`,[f.main.id]);
    await client.query(`
      WITH sprint AS (
        INSERT INTO board_sprints(project_id,board_id,name)
        SELECT $1,id,'Декабрьская приёмка' FROM boards WHERE project_id=$1 RETURNING id
      ) UPDATE issues i SET board_sprint_id=s.id FROM sprint s WHERE i.project_id=$1 AND i.number%10=0`,[f.main.id]);
    await client.query(`
      WITH field AS (
        INSERT INTO customfield_definitions(owner_project_id,name,kind) VALUES($1,'Номер склада','text') RETURNING id
      ) INSERT INTO customfield_values(issue_id,field_id,value,text_value)
      SELECT i.id,f.id,to_jsonb('Помещение № '||i.number),'Помещение № '||i.number
      FROM issues i CROSS JOIN field f WHERE i.project_id=$1 AND i.number%10=0`,[f.main.id]);
    await client.query(`
      INSERT INTO issue_links(source_id,target_id,kind)
      SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number-1
      WHERE a.project_id=$1 AND a.number%10=0`,[f.main.id]);
  });
  await f.db.pool.query("UPDATE projects SET notification_rules='{\"created\":[\"author\"]}' WHERE id=$1",[f.main.id]);
  const attachment = new FormData();
  const content = 'Смета № 43\n'+'Проверено по журналу поставок.\n'.repeat(3000);
  attachment.append('file',new Blob([content],{type:'text/plain'}),'Акт приёмки.txt');
  await response(await fetch(f.base+'/issues/'+f.main.key+'-1/attachments',{
    method:'POST',body:attachment,headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},
  }),201);
  const source = route(f.main.id)+'/archive?mode=project&stream=true';
  await response(await f.request(f.viewer,source),403);
  const download = await f.request(f.admin,source);
  assert.equal(download.status,200,download.status===200 ? undefined : await download.text());
  assert.match(download.headers.get('content-type') ?? '',/application\/x-ndjson/);
  const target = await f.project('STREAM');
  const path = route(target.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const lines = (await download.text()).trimEnd().split('\n');
  const header = siteProjectStreamHeaderSchema.parse(JSON.parse(lines.shift()!));
  const end = siteProjectStreamEndSchema.parse(JSON.parse(lines.pop()!));
  assert.equal(end.records,lines.length);
  const upload = siteProjectUploadSchema.parse(await response(await f.request(f.admin,path+'/uploads','POST',{revision,header}),201));
  const base = path+'/uploads/'+upload.id;
  await response(await f.request(f.admin,path+'/uploads/повреждённый-идентификатор','PUT',{offset:0,records:[]}),400);
  await response(await f.request(f.admin,base+'/preview','POST',end),409);
  for (let offset=0;offset<lines.length;offset+=200) {
    const records = lines.slice(offset,offset+200).map(line=>siteProjectStreamRecordSchema.parse(JSON.parse(line)));
    const body = {offset,records};
    const send = async () => siteProjectUploadSchema.parse(await response(await f.request(f.admin,base,'PUT',body),200));
    assert.equal((await send()).records,offset+records.length);
    if (offset===0) {
      assert.deepEqual(await send(),{id:upload.id,records:records.length});
      await response(await f.request(f.admin,base,'PUT',{offset:0,
        records:[{kind:'principal',data:{token:'role:admin',name:'Неправильная порция'}}]}),409);
    }
  }
  const preview = await response<{conflicts:unknown[];issueCount:number}>(await f.request(f.admin,base+'/preview','POST',end),200);
  assert.deepEqual(preview.conflicts,[]);
  assert.equal(preview.issueCount,count);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const job = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,base+'/import','POST',end),202));
  for (let attempt=0;;attempt++) {
    const current = siteProjectImportJobSchema.parse(await response(await f.request(f.admin,path+'/imports/'+job.id),200));
    if (current.state==='completed') break;
    assert.notEqual(current.state,'failed',current.errorCode ?? '');
    assert.ok(attempt<1200,'Import exceeded the test deadline');
    await delay(100);
  }
  const {rows:[actual]} = await f.db.pool.query(`
    SELECT count(*)::int AS issues,
      count(*) FILTER (WHERE i.author_id=$2 AND i.assignee_id=$3)::int AS users,
      (SELECT count(*)::int FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1) AS comments,
      (SELECT count(*)::int FROM worklog_entries w WHERE w.project_id=$1) AS worklogs,
      (SELECT count(*)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1 AND h.field='title') AS history,
      (SELECT count(*)::int FROM issue_components WHERE project_id=$1) AS components,
      (SELECT count(*)::int FROM release_issue_versions WHERE project_id=$1) AS versions,
      (SELECT count(*)::int FROM customfield_values v JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1) AS fields,
      (SELECT count(*)::int FROM issues WHERE project_id=$1 AND board_sprint_id IS NOT NULL) AS sprints,
      (SELECT count(*)::int FROM issue_links l JOIN issues i ON i.id=l.source_id WHERE i.project_id=$1) AS links,
      (SELECT count(*)::int FROM issue_attachments a JOIN issues i ON i.id=a.issue_id WHERE i.project_id=$1) AS attachments,
      (SELECT notification_rules->'created' FROM projects WHERE id=$1) AS notifications,
      (SELECT p.permission_scheme_id<>s.permission_scheme_id FROM projects p,projects s WHERE p.id=$1 AND s.id=$4) AS "portablePermissionScheme"
    FROM issues i WHERE i.project_id=$1`,[target.id,f.admin.id,f.member.id,f.main.id]);
  assert.deepEqual(actual,{issues:count,users:count,comments:count/10,worklogs:count/10,history:count/10,
    components:count/10,versions:count/10,fields:count/10,sprints:count/10,links:count/10,attachments:1,
    notifications:['author'],portablePermissionScheme:true});
  const {rows:[copied]} = await f.db.pool.query<{id:string}>(`
    SELECT a.id FROM issue_attachments a JOIN issues i ON i.id=a.issue_id WHERE i.project_id=$1 AND i.number=1`,[target.id]);
  const downloaded = await f.request(f.admin,'/issues/'+target.key+'-1/attachments/'+copied!.id);
  assert.equal(downloaded.status,200);
  assert.equal(await downloaded.text(),content);
});
