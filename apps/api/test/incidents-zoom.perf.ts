import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Page,ZoomMeetingDetails} from '@taskcup/shared';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const projectKey='ZOOMLOAD';
const issueCount=200_000;
const seed=perfIssues(projectKey,issueCount);
const tables=['issues','query_document_issue_rows','incident_zoom_meetings','incident_zoom_issue_schedule','permission_levels'];
const dataset={
  ...seed,sources:[...seed.sources,__filename],
  async build(pool:Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,tables);
    await seed.build(pool);
    const project=await perfProject(pool,projectKey);
    const {rows:[level]}=await pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Закрытые проверки инфраструктуры',ARRAY['role:viewer']) RETURNING id`,[project.id]);
    await pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number%11=0',[project.id,level!.id]);
    await pool.query(`
      INSERT INTO incident_zoom_meetings(id,project_id,issue_id,request_id,topic,starts_at,duration,
        state,remote_id,join_url,created_at)
      SELECT gen_random_uuid(),i.project_id,i.id,gen_random_uuid(),
        CASE n%4 WHEN 0 THEN 'Разбор доставки' WHEN 1 THEN 'Проверка инфраструктуры'
          WHEN 2 THEN 'Разбор обращения' ELSE 'Обсудить выпуск' END || ' · '||i.number,
        statement_timestamp()-(i.number%360)*interval '1 day'-(n%30)*interval '1 minute',
        15+(i.number+n)%90,
        CASE WHEN n%3=0 THEN 'expired' WHEN n%3=1 THEN 'cancelled' ELSE 'failed' END,
        CASE WHEN n<>2 THEN (84000000000+i.number)::text END,
        NULL,statement_timestamp()-n*interval '1 month'
      FROM issues i CROSS JOIN LATERAL generate_series(1,2+CASE WHEN i.number%2=0 THEN 1 ELSE 0 END) history(n)
      WHERE i.project_id=$1 AND i.number%13<>0
      UNION ALL
      SELECT gen_random_uuid(),i.project_id,i.id,gen_random_uuid(),'Встреча с командой · '||i.number,
        date_trunc('year',statement_timestamp())+interval '1 year'+(i.number%360)*interval '1 day',30+i.number%60,'scheduled',
        (85000000000+i.number)::text,'https://zoom.us/j/'||(85000000000+i.number)::text,statement_timestamp()
      FROM issues i WHERE i.project_id=$1 AND i.number%3=0
      UNION ALL
      SELECT gen_random_uuid(),i.project_id,i.id,gen_random_uuid(),'Повторная сверка · '||i.number,
        date_trunc('year',statement_timestamp())+interval '1 year'+(2+(i.number%360))*interval '1 day',25,'scheduled',
        (86000000000+i.number)::text,'https://zoom.us/j/'||(86000000000+i.number)::text,statement_timestamp()
      FROM issues i WHERE i.project_id=$1 AND i.number%15=0`,[project.id]);
  },
};

function p95(samples:number[]) {
  return samples.sort((left,right)=>left-right)[Math.ceil(samples.length*0.95)-1]!;
}

for(const mode of perfStatsModes()) {
  test('Zoom card and wide negative TQL sort with 200,000 issues and at least 500,000 meetings ('+mode+' statistics)',async t=>{
    for(let run=1;run<=3;run++) await t.test('run '+run,async t=>{
      const {db,base,close}=await createTestServer(undefined,dataset);
      t.after(close);
      const project=await perfProject(db.pool,projectKey);
      assert.equal(project.lastNumber,issueCount);
      const {rows:[volume]}=await db.pool.query<{count:number;scheduled:number}>(`
        SELECT count(*)::int,count(*) FILTER (WHERE state='scheduled')::int AS scheduled
        FROM incident_zoom_meetings WHERE project_id=$1`,[project.id]);
      assert.ok(volume!.count>=500_000 && volume!.scheduled>=50_000);
      await analyzePerfTables(db.pool,mode,tables);
      const token=randomBytes(32).toString('hex');
      await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId,tokenHash(token)]);
      const headers={cookie:sessionCookie+'='+token};
      const cardNumbers={active:[] as number[],history:[] as number[],empty:[] as number[]};
      const cardTimes={active:[] as number[],history:[] as number[],empty:[] as number[]};
      const searchTimes:number[]=[];
      for (let index=1;Object.values(cardNumbers).some(numbers=>numbers.length<37);index++) {
        const number=1+(2987*index)%issueCount;
        if (number%11===0) continue;
        const group=number%3===0?'active':number%13===0?'empty':'history';
        if (cardNumbers[group].length<37) cardNumbers[group].push(number);
      }
      const issuePath=(number:number)=>base+'/issues/'+projectKey+'-'+number+'/incidents/zoom';
      assert.deepEqual(await response(await fetch(issuePath(33),{headers}),404),
        await response(await fetch(issuePath(issueCount+1),{headers}),404));
      const q='project = '+projectKey+' AND zoomMeeting != "'+(new Date().getUTCFullYear()+1)+'-06-15" ORDER BY zoomMeeting DESC';
      let cursor:string|undefined;
      for(let index=0;index<37;index++) {
        for (const group of ['active','history','empty'] as const) {
          const cardStarted=performance.now();
          const card=await response<ZoomMeetingDetails>(await fetch(issuePath(cardNumbers[group][index]!),{headers}),200);
          if(index>=5) cardTimes[group].push(performance.now()-cardStarted);
          if (group==='active') assert.equal(card.meeting?.state,'scheduled');
          if (group==='history') assert.ok(card.meeting && card.meeting.state!=='scheduled');
          if (group==='empty') assert.equal(card.meeting,null);
        }
        const params=new URLSearchParams({q,limit:'50',...(cursor&&{cursor})});
        const searchStarted=performance.now();
        const page=await response<Page<{key:string}>>(await fetch(base+'/query/search?'+params,{headers}),200);
        if(index>=5) searchTimes.push(performance.now()-searchStarted);
        assert.equal(page.items.length,50);
        assert.ok(page.items.every(item=>Number(item.key.split('-').at(-1))%11!==0));
        assert.ok(page.nextCursor && page.nextCursor!==cursor);
        cursor=page.nextCursor;
      }
      const card=Object.entries(cardTimes).map(([group,times])=>[group,p95(times)] as const);
      const search=p95(searchTimes);
      t.diagnostic('Zoom card p95 '+card.map(([group,time])=>group+' '+time.toFixed(2)).join(', ')+
        ' ms, TQL p95 '+search.toFixed(2)+' ms');
      assert.ok(card.every(([,time])=>time<100),'Zoom card endpoint p95 must be below 100 ms for each shape');
      assert.ok(search<300,'Zoom TQL p95 must be below 300 ms');
    });
  });
}
