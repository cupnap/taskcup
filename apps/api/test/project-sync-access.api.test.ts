import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('administrators can inspect a project pass while an unrelated connection is indistinguishable from a missing one',async t=>{
  const {request,main,db,admin,outsider}=await issueFixture(t);
  const {rows:[site]}=await db.pool.query(`INSERT INTO peer_sites(project_id,name,provider,base_url)
    VALUES($1,'Warehouse Cloud','jira-cloud','https://warehouse.example') RETURNING id`,[main.id]);
  const path='/projects/'+main.id+'/peer-sites/'+site.id+'/project-sync/status?remoteProject=10000';
  assert.deepEqual(await response(await request(admin,path),200),{pass:null});
  const hidden=await request(outsider,path);
  const missing=await request(outsider,path.replace(site.id,'00000000-0000-4000-8000-000000000001'));
  assert.equal(hidden.status,missing.status);
  assert.deepEqual(await hidden.json(),await missing.json());
});
