import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';

test('a project pass starts inbound and persists its checkpoint independently of a worker lease',async t=>{
  const {db,main,admin}=await issueFixture(t);
  const {rows:[schema]}=await db.pool.query("SELECT to_regclass('peer_project_passes')::text AS name");
  assert.equal(schema.name,'peer_project_passes','a project pass must survive process restart');
  const {rows:[site]}=await db.pool.query(`INSERT INTO peer_sites(project_id,name,provider,base_url)
    VALUES($1,'Warehouse','jira-cloud','https://warehouse.example') RETURNING id`,[main.id]);
  await db.pool.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
    VALUES($1,false,false,false,'[]','token','configured')`,[site.id]);
  const {rows:[pass]}=await db.pool.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,actor_id)
    VALUES($1,$1,'10000',$2) RETURNING direction,phase,state,checkpoint`,[site.id,admin.id]);
  assert.deepEqual(pass,{direction:'inbound',phase:'snapshot',state:'running',checkpoint:{page:null,watermark:null}});
});

test('removing the origin keeps destination pairs disconnected from the outbound worker',async t=>{
  const {db,main,admin}=await issueFixture(t);
  const {rows:[origin,destination]}=await db.pool.query(`INSERT INTO peer_sites(project_id,name,provider,base_url)
    VALUES($1,'Warehouse','jira-cloud','https://warehouse.example'),($1,'Other site','jira-cloud','https://other.example')
    RETURNING id`,[main.id]);
  await db.pool.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
    SELECT unnest($1::uuid[]),false,false,false,'[]','token','configured'`,[[origin.id,destination.id]]);
  await db.pool.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,actor_id,direction)
    VALUES($1,$2,'10000',$3,'both')`,[destination.id,origin.id,admin.id]);
  await db.pool.query('DELETE FROM peer_sites WHERE id=$1',[origin.id]);
  assert.deepEqual((await db.pool.query('SELECT state,direction FROM peer_project_passes WHERE site_id=$1',[destination.id])).rows,
    [{state:'disconnected',direction:'inbound'}]);
});

test('a project source can store its provider identifier without a database migration per adapter',async t=>{
  const {db,main}=await issueFixture(t);
  const {rows:[site]}=await db.pool.query(`INSERT INTO peer_sites(project_id,name,provider,base_url)
    VALUES($1,'Warehouse adapter','warehouse-test','https://warehouse.example') RETURNING provider`,[main.id]);
  assert.equal(site.provider,'warehouse-test');
});
