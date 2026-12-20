import assert from 'node:assert/strict';
import {test} from 'node:test';
import {peerFixedSiteBases} from '@taskcup/shared';
import type {SourceIssue,SourcePerson} from '../src/modules/peer-sync/project-source';
import {connectSource,writingSources} from './fixtures/project-source-writers';
import {people as youtrackPeople} from './fixtures/project-source-youtrack';
import {passFixture} from './fixtures/project-sync-pass';
import {withWebhookEnv} from './fixtures/webhooks';

const siteAddresses:Partial<Record<string,string>>=peerFixedSiteBases;
// The others show no address of an assignee to the connected account.
const showsAddresses=new Set(['asana','azure-devops','clickup','linear','monday','youtrack']);

for (const provider of Object.keys(writingSources) as (keyof typeof writingSources)[])
  test(provider+': an assignee is matched by address during the transfer, and one without an account is named in the report',async t=>{
    withWebhookEnv(t);
    if (provider==='youtrack') youtrackPeople.oleg.email='oleg@example.test';
    const served=await writingSources[provider](t),{project}=served;
    const f=await passFixture(t,local=>connectSource(local,provider,served),{provider,name:'Company tracker',
      baseUrl:siteAddresses[provider]??'https://tracker.example',remoteProject:project.id,credential:served.credential});
    const source=await f.connect(),environment=await source.environment?.(project),issues:SourceIssue[]=[];
    for (let page:string|null=null,watermark:string|null=null;;) {
      const read=await source.issues(project,{page,watermark},{projectKey:project.key,environment});
      issues.push(...read.items);
      if (read.next===null) break;
      ({next:page,watermark}=read);
    }
    const assigned=new Map(issues.flatMap(issue=>issue.availability==='available' && issue.assignee?[[issue.id,issue.assignee] as const]:[]));
    assert.ok(assigned.size,'the fixture has an assigned issue');
    const known=[...assigned.values()].find(person=>person.email);
    assert.equal(Boolean(known),showsAddresses.has(provider));
    if (known) await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1',[f.admin.id,known.email!.toLowerCase()]);
    await f.start(undefined,{confirmUnrestricted:true});
    await f.idle();
    const {rows}=await f.db.pool.query<{id:string;assignee:string|null;names:string[]|null}>(`SELECT b.remote_id AS id,i.assignee_id AS assignee,r.lost_values AS names
      FROM peer_project_passes p JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id
      LEFT JOIN peer_project_reports r ON r.site_id=p.site_id AND r.remote_id=b.remote_id AND r.reason='unmapped' WHERE p.source_site_id=$1`,[f.site.id]);
    const transferred=rows.filter(row=>assigned.has(row.id)),same=(person:SourcePerson)=>Boolean(known) && person.id===known!.id;
    assert.ok(transferred.length);
    assert.deepEqual(transferred.map(row=>[row.id,row.assignee,row.names]),transferred.map(({id})=>{
      const person=assigned.get(id)!;
      return same(person)?[id,f.admin.id,null]:[id,null,[person.name]];
    }));
  });
