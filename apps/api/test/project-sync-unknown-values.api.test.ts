import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceCheckpoint,SourceProject} from '../src/modules/peer-sync/project-source';
import {sourceEnum} from '../src/modules/peer-sync/providers/source-http';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

// A source reads a value outside a documented set, as Jira does for a sprint state it added after the documentation.
const sprintState=sourceEnum(['future','active','closed'],'future');

class GrowingSource extends PassSource {
  override async issues(project:SourceProject,cursor:SourceCheckpoint) {
    assert.equal(sprintState.parse('archived'),'future');
    assert.equal(sprintState.parse('active'),'active');
    return super.issues(project,cursor);
  }
}

test('an unknown source value takes its fallback and is named in the transfer report with the value the source sent',async t=>{
  const f=await passFixture(t,new GrowingSource(2));
  await f.start();
  await f.idle();
  const {rows}=await f.db.pool.query<{id:string;warnings:string[]}>(`SELECT r.remote_id AS id,r.warning_codes AS warnings
    FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.reason='unknown-value'`,[f.site.id]);
  assert.deepEqual(rows,[{id:'future|active|closed:archived',warnings:['future']}]);
  const problems=await until(async()=>(await f.status())?.problems,'the transfer status was not read',5000);
  assert.ok(problems.some(problem=>problem.reason==='unknown-value'),'the status counts the replaced value');
  assert.equal((await f.rows()).length,2,'the records that carried the value are transferred');
});
