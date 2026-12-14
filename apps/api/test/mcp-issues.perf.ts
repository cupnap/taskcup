import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

for(const mode of perfStatsModes()) test('200k issues through MCP search and issue detail ('+mode+' statistics)',async t=>{
  const f=await issueFixture(t,undefined,perfIssues('FLEET',200_000));
  const project=await perfProject(f.db.pool,'FLEET');
  await analyzePerfTables(f.db.pool,mode,['issues','issue_statuses','projects','project_members']);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM issues WHERE project_id=$1',[project.id])).rows[0].n,200000);
  for(let run=1;run<=3;run++){
    const reader=await f.user('Диспетчер смены '+run);
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,reader.id]);
    const call=await issueToolClient(f,reader,['read'],false);
    const search:number[]=[],card:number[]=[],projects:number[]=[],boards:number[]=[];
    for(let i=0;i<23;i++){
      const start=performance.now();
      const page=await call<{items:{key:string}[];count:number;nextCursor:string}>('searchIssuesUsingTql',
        {tql:'project = FLEET AND status != "Готово" ORDER BY rank',limit:50});
      const middle=performance.now();
      assert.ok(page.count>=50000);
      assert.equal(page.items.length,50);
      assert.ok(page.nextCursor);
      const issueKey='FLEET-'+(1+run*231+i*1789);
      const issue=await call<{key:string}>('getIssue',{issueKey});
      const end=performance.now();
      assert.equal(issue.key,issueKey);
      const accessible=await call<{items:{id:string}[]}>('getVisibleProjectsList',{limit:50});
      const listed=performance.now();
      assert.ok(accessible.items.some(row=>row.id===project.id));
      const visibleBoards=await call<{items:{name:string}[]}>('getProjectBoards',{projectId:project.id});
      const finished=performance.now();
      assert.ok(visibleBoards.items.some(row=>row.name==='Основная доска'));
      if(i>=3){
        search.push(middle-start);
        card.push(end-middle);
        projects.push(listed-end);
        boards.push(finished-listed);
      }
    }
    const p95=(samples:number[])=>samples.sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;
    t.diagnostic(mode+' run '+run+' MCP search p95 '+p95(search).toFixed(2)+' ms, issue detail p95 '+p95(card).toFixed(2)+' ms, projects p95 '+p95(projects).toFixed(2)+' ms, boards p95 '+p95(boards).toFixed(2)+' ms');
    assert.ok(p95(projects)<300);
    assert.ok(p95(boards)<300);
    assert.ok(p95(search)<300);
    assert.ok(p95(card)<100);
  }
});
