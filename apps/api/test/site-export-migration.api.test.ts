import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { migrate } from '../src/migrate';

test('site backup migrations preserve a seeded site and default to open access and disabled scheduling', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.href});
  const name = 'taskcup_before_site_export_'+randomUUID().replaceAll('-','');
  url.pathname = '/'+name;
  const db = new Pool({connectionString:url.href});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(db,'3650');
    const seed = (await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n');
    await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{
      env:{...process.env,...Object.fromEntries(seed.map(line=>line.split('='))),DATABASE_URL:url.href},
    });
    await db.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,1,t.id,s.id,r.id,'Подготовить пробное восстановление',p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r WHERE r.is_default`);
    const snapshot = async () => ({
      projects:(await db.query('SELECT id,key,name,lead_id FROM projects ORDER BY id')).rows,
      users:(await db.query('SELECT id,email,name,password_hash FROM users ORDER BY id')).rows,
      issues:(await db.query('SELECT id,project_id,number,title,author_id,status_id FROM issues ORDER BY id')).rows,
    });
    const before = await snapshot();
    assert.deepEqual([before.projects.length,before.users.length,before.issues.length],[2,4,2]);
    await migrate(db,'3664');
    const pending = randomUUID();
    const project = before.projects[0]!;
    await db.query('INSERT INTO site_export_project_lanes(project_id) VALUES($1)',[project.id]);
    await db.query(`INSERT INTO site_export_project_imports
      (id,project_id,actor_id,credential,fingerprint,revision,workflow,configuration_entry,event,moves,state,step,cursor,attempts,processed,total)
      SELECT $1,p.id,p.lead_id,'{}',repeat('a',64),repeat('b',64),w.live,jsonb_build_object('key',p.key,'name',p.name),
        jsonb_build_object('type','site-export.project.imported','payload',jsonb_build_object('mode','project','projectId',p.id,'jobId',$1::uuid)),
        jsonb_build_array(jsonb_build_object('projectId',p.id,'stage','workflow'),jsonb_build_object('projectId',p.id,'stage','issues'),
          jsonb_build_object('projectId',p.id,'stage','apply')),
        'running',1,$1,2,1,1
      FROM projects p JOIN workflow_schemes w ON w.project_id=p.id WHERE p.id=$2`,[pending,project.id]);
    await migrate(db);
    assert.deepEqual(await snapshot(),before);
    const {rows:[resume]} = await db.query(`SELECT step,cursor,attempts,processed,
      ARRAY(SELECT move->>'stage' FROM jsonb_array_elements(moves) move) AS stages
      FROM site_export_project_imports WHERE id=$1`,[pending]);
    assert.deepEqual(resume,{step:0,cursor:null,attempts:0,processed:0,stages:['initialize','legacy']});
    const {rows:[settings]} = await db.query(`SELECT m.enabled AS maintenance,s.enabled AS scheduling,s.next_run_at
      FROM site_export_maintenance m CROSS JOIN site_export_schedule s`);
    assert.deepEqual(settings,{maintenance:false,scheduling:false,next_run_at:null});
    assert.equal((await db.query('SELECT 1 FROM site_export_backups')).rowCount,0);
    assert.equal((await db.query('SELECT 1 FROM site_export_sandbox')).rowCount,0);
  } finally {
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});
