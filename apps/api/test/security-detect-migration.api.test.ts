import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {createTestServer} from './harness';

test('scan scheduling migration preserves seeded issues, existing gap marks and pending retroscan progress',async t=>{
  const snapshot = async (pool:Pool) => ({
    projects:(await pool.query('SELECT id,key,name FROM projects ORDER BY id')).rows,
    issues:(await pool.query('SELECT id,project_id,title,author_id FROM issues ORDER BY id')).rows,
    attachments:(await pool.query('SELECT id,issue_id,name,size FROM issue_attachments ORDER BY id')).rows,
    scans:(await pool.query(`SELECT attachment_id,issue_id,project_id,status,reason,position,tail
      FROM security_detect_attachment_scans ORDER BY attachment_id`)).rows,
  });
  let before:Awaited<ReturnType<typeof snapshot>>;
  const server = await createTestServer(async()=>{
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const seed = (await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n');
      await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{
        env:{...process.env,...Object.fromEntries(seed.map(row=>row.split('=')))},
      });
      const {rows:[issue]} = await legacy.query<{id:string;project_id:string;author_id:string}>(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Закрыть сверку по договору',p.lead_id FROM projects p
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
        WHERE p.key='MOB' AND r.is_default RETURNING id,project_id,author_id`);
      assert.ok(issue);
      const {rows:[retroscan]} = await legacy.query<{id:string}>(`INSERT INTO security_detect_retroscans
        (actor_id,project_id,owner,state,phase,processed,total,ready_at)
        VALUES($1,$2,$2::uuid::text,'running','attachments',2,3,now()+interval '1 hour') RETURNING id`,
      [issue.author_id,issue.project_id]);
      assert.ok(retroscan);
      await legacy.query(`WITH attachments AS (
          INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
          VALUES(gen_random_uuid(),$1,$2,'акт.docx','application/octet-stream',32768,false),
                (gen_random_uuid(),$1,$2,'архив.zip','application/octet-stream',131072,false)
          RETURNING id,name
        ) INSERT INTO security_detect_attachment_scans
          (attachment_id,issue_id,project_id,source_id,source_at,retroscan_id,status,reason,position,tail,ready_at)
        SELECT id,$1,$3,gen_random_uuid(),now(),CASE WHEN name='акт.docx' THEN $4::uuid END,
          CASE WHEN name='акт.docx' THEN 'queued' ELSE 'unscanned' END,
          CASE WHEN name='архив.zip' THEN 'unsupportedType' END,128,'Сверка',now()+interval '1 hour'
        FROM attachments`,[issue.id,issue.author_id,issue.project_id,retroscan.id]);
      before = await snapshot(legacy);
      assert.deepEqual([before.projects.length,before.issues.length,before.attachments.length],[2,1,2]);
    } finally {
      await legacy.end();
    }
    return createApp();
  },undefined,'3538');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool),before!);
  assert.deepEqual((await server.db.pool.query('SELECT alert_on_partial_scan FROM security_detect_settings')).rows,
    [{alert_on_partial_scan:true}]);
  const {rows} = await server.db.pool.query(`SELECT r.processed::int,s.finding FROM security_detect_retroscans r
    JOIN security_detect_retroscan_attachments s ON s.retroscan_id=r.id`);
  assert.deepEqual(rows,[{processed:1,finding:null}]);
});
