import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {defaultMailPreferences} from '@taskcup/shared';
import type {Pool} from 'pg';
import {MailSettings} from '../src/modules/mail/settings';
import {createGreenmailAccount, greenmailHost, greenmailSmtpPort, readMailbox} from './fixtures/greenmail';
import {createTestServer, type TestDataset} from './harness';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const projectKey = 'MRTE';
const issueCount = 200_000;
const historyCount = 500_000;
const measurements = 25;
const warmup = 3;
const tables = [
  'users','projects','issues','project_members','permission_groups','permission_group_members',
  'customfield_definitions','customfield_values','project_components','issue_components',
  'mail_preferences','mail_delivery','mail_delivery_queue_heads','mail_source_events','outbox_events',
];
const roles = [
  ['user-field','Анастасия Воронцова'],
  ['group-field','Олег Казаков'],
  ['project-group','Наталья Соколова'],
  ['component-lead','Игорь Зорин'],
  ['outside','Евгения Громова'],
] as const;

async function seedRecipients(pool: Pool, projectId: string) {
  const {rows:people} = await pool.query<{id:string}>(
    `INSERT INTO users(email,name,language)
     SELECT r.role||'@taskcup.test',r.name,'ru'
     FROM jsonb_to_recordset($1::jsonb) r(role text,name text) RETURNING id`,
    [JSON.stringify(roles.map(([role,name]) => ({role,name})))],
  );
  const [user,fieldGroupMember,directGroupMember,lead,outsider] = people.map(({id})=>id);
  await pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT $1,id,'member' FROM unnest($2::uuid[]) id`,[projectId,[user,fieldGroupMember,directGroupMember,lead]]);
  const {rows:groups} = await pool.query<{id:string}>(
    `INSERT INTO permission_groups(name) VALUES('Бригада ночной смены'),('Диспетчеры железнодорожного склада') RETURNING id`);
  const [fieldGroup,directGroup] = groups.map(({id})=>id);
  await pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3),($4,$5)',
    [fieldGroup,fieldGroupMember,outsider,directGroup,directGroupMember]);

  const {rows:fields} = await pool.query<{id:string}>(
    `INSERT INTO customfield_definitions(owner_project_id,name,kind)
     VALUES ($1,'Ответственные за выдачу','users'),($1,'Группа на разгрузке','group') RETURNING id`,[projectId]);
  const [userField,groupField] = fields.map(({id})=>id);
  await pool.query(`INSERT INTO customfield_values(issue_id,field_id,value)
    SELECT i.id,v.field_id,v.value FROM issues i CROSS JOIN (
      VALUES($2::uuid,jsonb_build_array($3::uuid)),($4::uuid,to_jsonb($5::uuid))
    ) v(field_id,value) WHERE i.project_id=$1`,[projectId,userField,user,groupField,fieldGroup]);
  const {rows:[component]} = await pool.query<{id:string}>(`
    INSERT INTO project_components(project_id,name,lead_id)
    VALUES($1,'Разгрузка и распределение грузов',$2) RETURNING id`,[projectId,lead]);
  await pool.query(`INSERT INTO issue_components(project_id,issue_id,component_id)
    SELECT i.project_id,i.id,$2 FROM issues i WHERE i.project_id=$1`,[projectId,component!.id]);
  await pool.query(`UPDATE projects SET notification_rules=$2 WHERE id=$1`,[projectId,{updated:[
    'userField:'+userField,'groupField:'+groupField,'group:'+directGroup,'componentLead',
  ]}]);
  return [user,fieldGroupMember,directGroupMember,lead];
}

const issuesDataset = perfIssues(projectKey,issueCount);
const dataset: TestDataset = {
  name:'mailrouting',
  sources:[...issuesDataset.sources,__filename],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    await issuesDataset.build(pool);
    const project = await perfProject(pool,projectKey);
    const recipients = await seedRecipients(pool,project.id);
    const past = await pool.query(`
      INSERT INTO mail_delivery(user_id,issue_id,state,attempts,created_at,available_at,completed_at,items)
      SELECT ($2::uuid[])[1+(i.number+n)%4],i.id,'sent',1,previous.at,previous.at,previous.at+interval '150 milliseconds',
        jsonb_build_array(jsonb_build_object('kind','updated','fields',ARRAY['title'],'issueId',i.id,
          'projectId',i.project_id,'actorId',i.author_id,'at',previous.at))
      FROM issues i
      CROSS JOIN LATERAL generate_series(1,CASE WHEN i.number<=100000 THEN 3 ELSE 2 END) n
      CROSS JOIN LATERAL (SELECT statement_timestamp()-((i.number*37+n)%89+1)*interval '1 day' AS at) previous
      WHERE i.project_id=$1`,[project.id,recipients]);
    assert.equal(past.rowCount,historyCount);
  },
};

function percentile(values: number[]) {
  return values.sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;
}

async function accepted(pool: Pool, issueId: string, recipients: string[]) {
  const deadline = performance.now() + 6000;
  do {
    const {rows} = await pool.query<{id:string;userId:string;routeMs:number;smtpMs:number}>(`
      SELECT d.id,d.user_id AS "userId", extract(epoch FROM (d.created_at-e.created_at))::float8*1000 AS "routeMs",
        extract(epoch FROM (d.completed_at-e.created_at))::float8*1000 AS "smtpMs"
      FROM outbox_events e JOIN mail_delivery d ON d.issue_id=(e.payload->>'issueId')::uuid
      WHERE e.type='issue.updated' AND e.payload->>'issueId'=$1 AND d.state='sent' AND d.user_id=ANY($2::uuid[])
        AND d.created_at>=e.created_at`,[issueId,recipients]);
    if (rows.length >= recipients.length-1) return rows;
    await delay(27);
  } while (performance.now() < deadline);
  assert.fail('SMTP did not accept each expected message for ' + issueId);
}

for (const mode of perfStatsModes()) {
  test('mail routing through user and group fields, group membership and component leads ('+mode+')',async t=>{
    for (let run=1;run<=1;run++) {
      await t.test('sample '+run,{timeout:180_000},async sample=>{
        const previous = process.env.OUTBOUND_ALLOWLIST;
        process.env.OUTBOUND_ALLOWLIST = greenmailHost;
        sample.after(() => {
          if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
          else process.env.OUTBOUND_ALLOWLIST = previous;
        });
        const f = await createTestServer(undefined,dataset);
        sample.after(f.close);
        const {pool} = f.db;
        const smtp = await createGreenmailAccount();
        const settings = f.app.get(MailSettings);
        await settings.configure({host:greenmailHost,port:greenmailSmtpPort,security:'tls',
          username:smtp.login,password:smtp.password,from:smtp.email});
        const recipients: string[] = [];
        const expected = new Map<string,Set<string>>();
        const inboxes = [];
        for (const [role] of roles) {
          const inbox = await createGreenmailAccount();
          const {rows:[person]} = await pool.query<{id:string}>(
            'UPDATE users SET email=$2 WHERE email=$1 RETURNING id',[role+'@taskcup.test',inbox.email]);
          assert.ok(person);
          await settings.savePreferences(person.id,{...defaultMailPreferences,enabled:true,timing:'immediate'});
          recipients.push(person.id);
          if (role!=='outside') expected.set(person.id,new Set());
          inboxes.push({id:person.id,inbox});
        }
        const project = await perfProject(pool,projectKey);
        const {rows:issues} = await pool.query<{id:string}>(`
          SELECT id FROM issues WHERE project_id=$1 AND number=ANY($2::int[]) ORDER BY number`,
        [project.id,Array.from({length:measurements+warmup},(_,ordinal)=>1000+ordinal*6203)]);
        assert.equal(issues.length,measurements+warmup);
        await analyzePerfTables(pool,mode,tables);

        const route: number[] = [];
        const elapsed: number[] = [];
        for (const [ordinal,issue] of issues.entries()) {
          await delay(7+(ordinal*47)%137);
          await f.db.transaction(async tx => tx.publish({type:'issue.updated',payload:{
            projectId:project.id,issueId:issue.id,actorId:project.ownerId,fields:['title'],
          }}));
          const sent = await accepted(pool,issue.id,recipients);
          assert.deepEqual(sent.map(({userId})=>userId).sort(),[...expected.keys()].sort());
          for (const {id,userId} of sent) expected.get(userId)!.add('<taskcup.'+id+'@taskcup.invalid>');
          if (ordinal >= warmup) {
            route.push(Math.max(...sent.map(({routeMs}) => routeMs)));
            elapsed.push(Math.max(...sent.map(({smtpMs}) => smtpMs)));
          }
        }
        for (const {id,inbox} of inboxes)
          assert.deepEqual((await readMailbox(inbox)).map(mail=>mail.messageId).sort(),[...expected.get(id) ?? []].sort());
        const p95 = percentile(elapsed);
        sample.diagnostic(`${mode} #${run}: ${issueCount} issues, ${historyCount} historical deliveries, ${elapsed.length} samples, `+
          `routing p95 ${percentile(route).toFixed(1)} ms, last SMTP ack p95 ${p95.toFixed(1)} ms`);
        assert.ok(p95 < 300, 'Last SMTP acknowledgement p95 was '+p95.toFixed(1)+' ms');
      });
    }
  });
}
