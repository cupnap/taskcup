import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import type {Config} from '../src/modules/peer-sync/sync-store';
import {issueFixture,rejected,response} from './issues-fixture';
import {redmineFixture} from './fixtures/project-source-redmine';
import {apiKey,token} from './fixtures/project-source-trello';
import {origin,passFixture,PassSource} from './fixtures/project-sync-pass';
import {withWebhookEnv} from './fixtures/webhooks';

type Key=typeof projectSourceKeys[number];
const project={id:'7',key:'WH',name:'Склад'};
// The issue API of these sources answers with a mark of a closed record: security, visibility, is_private, confidential.
const marked=new Set<Key>(['jira-cloud','youtrack','redmine','gitlab']);

test('every source without a mark of closed records in its API says so before a transfer',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const {base,state}=await redmineFixture(t);
  state.admin=true;
  const config:Config={enabled:true,version:1,statuses:[],priorities:[],actorId:null,syncAttachments:true,syncComments:true,authentication:'token',authorization:'configured'};
  const connect=(provider:Key)=>f.app.get(ProjectSourceRegistry).connect({id:randomUUID(),projectId:f.main.id,provider,version:1,available:true,oauthPeerId:null,
    baseUrl:provider==='redmine'?base:'https://source.example'},config,{kind:'token',...provider==='trello'?{token,apiKey}:{token:'fixture-key'}},new AbortController().signal);
  const unmarked=async(provider:Key)=>Boolean(await (await connect(provider)).accessUnmarked?.(project));
  for (const provider of projectSourceKeys) assert.equal(await unmarked(provider),!marked.has(provider),provider);

  // https://www.redmine.org/projects/redmine/wiki/Rest_CustomFields needs an administrator; without the definitions
  // nobody knows which fields of the project are visible to some roles only.
  state.admin=false;
  assert.equal(await unmarked('redmine'),true,'the key cannot read field visibility');
});

class Unmarked extends PassSource {
  async accessUnmarked() {return true;}
}
const body={mapping:{types:{},statuses:{},priorities:{},people:{}}};

test('a transfer from a source without access marks starts only after the manager accepts it',async t=>{
  const f=await passFixture(t,new Unmarked(0));
  const preview=async()=>response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  const first=await preview();
  assert.deepEqual([first.accessConfirmationRequired,first.accessUnmarked],[true,true]);
  await rejected(await f.request(f.admin,f.path+'/start','POST',{...f.selection,...body}),409,'PROJECT_ACCESS_CONFIRMATION_REQUIRED');
  assert.equal((await f.db.pool.query('SELECT FROM projects WHERE key=$1',[origin.key])).rowCount,0);
  const started=await response<{pass:{projectId:string}}>(await f.request(f.admin,f.path+'/start','POST',{...f.selection,...body,confirmUnrestricted:true}),200);
  const {rows}=await f.db.pool.query(`SELECT actor_id AS actor,object_name AS name FROM audit_entries WHERE project_id=$1
    AND action='peer-sync.manage' AND object_name IS NOT NULL`,[started.pass.projectId]);
  assert.deepEqual(rows,[{actor:f.admin.id,name:'Accepted transfer of everything the source credential can read'}]);
  const later=await preview();
  assert.deepEqual([later.accessConfirmationRequired,later.accessUnmarked],[undefined,undefined],'an accepted project is not asked about again');
});

test('a source that marks closed records needs no acceptance',async t=>{
  const source:ProjectSource=new PassSource(0);
  const f=await passFixture(t,source);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.deepEqual([preview.accessConfirmationRequired,preview.accessUnmarked],[undefined,undefined]);
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,...body}),200);
});
