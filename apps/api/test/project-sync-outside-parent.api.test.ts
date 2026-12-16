import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSource,SourceIssue,SourceIssueIdentity,SourceProject} from '../src/modules/peer-sync/project-source';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

// Sources without project keys (ClickUp, Asana, monday) number issues in arrival order, so a parent counts as local
// until the first complete snapshot shows that it is not in the project.
class SequentialSource extends PassSource implements Required<Pick<ProjectSource,'readIssue'>> {
  constructor() {
    super(3,1);
    this.issue=(number:number)=>{
      const row:SourceIssue={...sourceIssue(number),numbering:'sequential',key:'SHOP_'+String(30000+number)};
      return number===2?{...row,parent:{id:'48000',key:'SHOP_48000'}}:row;
    };
  }
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    return this.issue(Number(issue.id)-30000);
  }
}

test('a sequential child whose parent is outside the project is transferred once the first snapshot ends',async t=>{
  const f=await passFixture(t,new SequentialSource());
  await f.start();
  await f.phase('changes');
  const finished=Date.now();
  const rows=await until(async()=>{
    const current=await f.rows();
    return current.length===3?current:undefined;
  },'the child must not wait for the next daily snapshot',20_000).catch(()=>f.rows());
  t.diagnostic('after '+String(Math.round((Date.now()-finished)/1000))+' s: '+JSON.stringify(rows.map(row=>row.title)));
  assert.deepEqual(rows.map(row=>row.title).sort(),['Поставка 1','Поставка 2','Поставка 3']);
  const {rows:reports}=await f.db.pool.query<{reason:string}>(`SELECT reason FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id
    WHERE p.source_site_id=$1 AND r.remote_id='30002' AND r.reason IN ('external-parent','missing-parent') ORDER BY reason`,[f.site.id]);
  assert.deepEqual(reports.map(row=>row.reason),['external-parent'],'the child is reported as placed without its outside parent');
});
