import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {DashboardWidgetData,Issue,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables=['issues','issue_comments','issue_history','query_documents','comment_activity_audiences','issue_comment_reactions'];

for (const mode of perfStatsModes()) test('10k comment thread with 9k restricted comments and revisions ('+mode+')',async t=>{
  const f=await issueFixture(t);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Журнал приёмки грузов'}),201);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at,visibility_kind,visibility_project_id)
    SELECT $1,$2,'Сообщение о приёмке груза № '||n,now()-n*interval '1 minute',
      CASE WHEN n<=9000 THEN 'internal' ELSE 'public' END,CASE WHEN n<=9000 THEN $3::uuid END
    FROM generate_series(1,10000) n`,[issue.id,f.member.id,f.main.id]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT issue_id,author_id,'commentBody.'||id,to_jsonb(body),to_jsonb(body||' · уточнение'),created_at+interval '10 seconds'
    FROM issue_comments WHERE issue_id=$1`,[issue.id]);
  const widget={id:randomUUID(),kind:'activity',column:0,source:{kind:'tql',q:'key = '+issue.key}};
  const board=await response<{id:string}>(await f.request(f.admin,'/dashboards','POST',{
    name:'Приёмка грузов',widgets:[widget],share:{kind:'all'},
  }),201);
  const dashboard='/dashboards/'+board.id+'/widgets/'+widget.id;
  await analyzePerfTables(f.db.pool,mode,tables);
  const failures:string[]=[];
  for (const [who,actor] of [['viewer',f.viewer],['member',f.member]] as const) {
    for (const route of ['comments?limit=50','comments?limit=50&order=oldest','activity?limit=50','history?limit=50',dashboard]) {
      async function sample() {
        const start=performance.now();
        if (route===dashboard) {
          const data=await response<DashboardWidgetData>(await f.request(actor,route),200);
          assert.ok(data.rows.length>0 && !data.error);
        } else {
          const page=await response<Page<{id:string}>>(await f.request(actor,'/issues/'+issue.key+'/'+route),200);
          assert.equal(page.items.length,50);
          assert.ok(page.nextCursor);
        }
        return performance.now()-start;
      }
      await sample();
      for (let run=1;run<=3;run++) {
        const samples=[];
        for (let i=0;i<21;i++) samples.push(await sample());
        const p95=samples.sort((a,b)=>a-b)[19]!;
        const label=mode+' run '+run+' '+who+' '+(route===dashboard?'activity widget':route)+' p95 '+p95.toFixed(2)+' ms';
        console.log(label);
        if (p95>=100) failures.push(label);
      }
    }
  }
  assert.deepEqual(failures,[]);
});
