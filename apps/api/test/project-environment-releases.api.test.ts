import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PassSource,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import type {SourceIssueEnvironment} from '../src/modules/peer-sync/project-environment';

test('version and component catalogues and assignments survive replay, local edits and outages',async t=>{
  const version={id:'v1',name:'Осень',released:true,archived:true,releaseDate:'2020-03-19'};
  const component={id:'c1',name:'Склад',description:'Warehouse'};
  const env={versions:[version],components:[component]};
  let values:SourceIssueEnvironment={fixVersions:['v1'],affectedVersions:['v1'],components:['c1']};
  const source=Object.assign(new PassSource(1),{environment:async()=>env});
  source.issue=(n:number)=>({...sourceIssue(n),environment:values});
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await f.control('pause');
  const [issue]=await f.rows();
  assert.ok(issue);
  const versions=()=>f.db.pool.query<{name:string;released:boolean;archived:boolean;date:string;field:string}>(`
    SELECT v.name,v.released,v.archived,v.release_date::text AS date,m.field FROM release_versions v JOIN release_issue_versions m
    ON m.version_id=v.id WHERE m.issue_id=$1 ORDER BY m.field`,[issue.id]);
  const components=()=>f.db.pool.query<{id:string;name:string;description:string}>(`
    SELECT c.id,c.name,c.description FROM project_components c JOIN issue_components m ON c.id=m.component_id WHERE m.issue_id=$1`,[issue.id]);
  const expected=(field:string)=>({name:version.name,released:true,archived:true,date:version.releaseDate,field});
  assert.deepEqual((await versions()).rows,[expected('affectedVersions'),expected('fixVersions')]);
  const [initial]=(await components()).rows;
  assert.equal(initial?.name,component.name);
  async function delta() {
    source.changeItems=[source.issue(1)];
    const calls=source.calls.length;
    await f.control('resume');
    const pass=await until(async()=>{
      if (!source.calls.slice(calls).some(c=>c.operation==='changes')) return;
      const row=await f.passRow();
      return row && !row.lease && row.remaining>0 ?row:undefined;
    },'change page did not commit');
    assert.equal(pass?.last_problem,source.mode==='offline'?'retry':null,JSON.stringify(pass));
    await f.control('pause');
  }
  await delta();
  assert.deepEqual((await versions()).rows,[expected('affectedVersions'),expected('fixVersions')]);
  assert.equal((await components()).rowCount,1);
  await f.db.pool.query('UPDATE project_components SET name=$2 WHERE id=$1',[initial!.id,'Local warehouse']);
  await f.db.pool.query("DELETE FROM release_issue_versions WHERE issue_id=$1 AND field='fixVersions'",[issue.id]);
  component.name='Remote warehouse';
  version.name='Весна';
  values={fixVersions:['v1'],affectedVersions:[],components:['c1']};
  source.mode='offline';
  await delta();
  assert.equal((await versions()).rows[0]?.name,'Осень');
  source.mode='up';
  await delta();
  assert.deepEqual((await versions()).rows,[]);
  assert.equal((await components()).rows[0]?.name,'Local warehouse');
  assert.equal((await f.status())?.problems.some(p=>p.reason==='conflict'),true);
  const {rows:[result]}=await f.db.pool.query('SELECT name FROM release_versions WHERE project_id=(SELECT project_id FROM issues WHERE id=$1)',[issue.id]);
  assert.equal(result.name,version.name);
});
