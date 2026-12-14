import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DetectionAlert,DetectionDetail,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

test('alerts retain bounded search and investigation times after a year of records',async t=>{
  const setting = 'SECURITY_DETECT_RETENTION_DAYS';
  const previous = process.env[setting];
  process.env[setting]='400';
  t.after(()=>{ if (previous===undefined) delete process.env[setting]; else process.env[setting]=previous; });
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.outsider.id]]);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Расследование инцидентов',principals:['user:'+f.admin.id],
  }),201);
  const issueIds:string[] = [];
  for (let i=0;i<40;i++) {
    const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Выгрузка реестра '+i}),201);
    if (i%2) await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
    issueIds.push(issue.id);
  }
  const tables = ['security_detect_alerts','security_detect_history','security_detect_alert_activity','audit_entries'];
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const count = async () => (await f.db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM security_detect_alerts')).rows[0]!.count;
  const existing = await count();
  const now = new Date();
  for (let batch=0;batch<10;batch++) {
    await f.db.pool.query(`INSERT INTO security_detect_alerts
      (created_at,updated_at,kind,severity,status,actor_id,correlation_key,evidence,project_id,issue_id)
      SELECT instant,instant,CASE WHEN n%4=0 THEN 'dlp' WHEN n%31=0 THEN 'massDelete' WHEN n%5=0 THEN 'massExport'
        WHEN n%3=0 THEN 'suspiciousLogin' ELSE 'permissionChange' END,
        CASE WHEN n%79=0 THEN 'critical' WHEN n%3=0 THEN 'medium' ELSE 'high' END,
        CASE WHEN n%97=0 THEN 'investigating' WHEN n%3=0 THEN 'open' ELSE 'resolved' END,
        actor,actor::text,jsonb_build_object('count',n%99+1,'classifications','[]'::jsonb),
        CASE WHEN n%4=0 THEN $4::uuid END,CASE WHEN n%4=0 THEN ($5::uuid[])[n/4%40+1] END
      FROM generate_series($1::integer*50000+1,($1::integer+1)*50000) n
      CROSS JOIN LATERAL (SELECT $2::timestamptz-n*interval '63 seconds' AS instant,
        CASE WHEN n%103=0 THEN $3::uuid ELSE md5((n%5009)::text)::uuid END AS actor) s`,
    [batch,now,f.member.id,f.main.id,issueIds]);
  }
  assert.equal(await count(),existing+500_000);
  const route = '/admin/security-detect/alerts';
  const facets = ['', '&kind=massDelete','&kind=dlp','&status=investigating','&severity=critical','&actorId='+f.member.id];
  const readers = [f.admin,f.outsider];
  const get = <T>(path:string,reader=f.admin) => f.request(reader,path).then(res=>response<T>(res,200));
  const alert = (await get<Page<DetectionAlert>>(route+'?limit=1&actorId='+f.member.id)).items[0]!;
  const bound = (await get<Page<DetectionAlert>>(route+'?limit=1&kind=dlp',f.outsider)).items[0]!;
  assert.equal(bound.contentAccess,'restricted');
  await f.db.pool.query(`INSERT INTO security_detect_history(alert_id,version,status) VALUES($1,1,$2)`,[alert.id,alert.status]);
  const p95 = (values:number[]) => values.sort((a,b)=>a-b)[Math.ceil(values.length*0.95)-1]!;
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool,mode,tables);
    for (let run=1;run<=3;run++) {
      const search:number[] = [];
      const detail:number[] = [];
      for (let round=0;round<7;round++) {
        for (const [facetIndex,facet] of facets.entries()) {
          let cursor:string|null = null;
          const reader = readers[(round+facetIndex)%2]!;
          for (let index=0;index<3;index++) {
            const begin = performance.now();
            const page:Page<DetectionAlert> = await get(route+'?limit=50'+facet+(cursor ? '&cursor='+cursor : ''),reader);
            if (round) search.push(performance.now()-begin);
            assert.equal(page.items.length,50);
            cursor = page.nextCursor;
            assert.ok(cursor);
          }
        }
        const begin = performance.now();
        const record = await get<DetectionDetail>(route+'/'+alert.id);
        if (round) detail.push(performance.now()-begin);
        assert.equal(record.alert.id,alert.id);
        assert.equal(record.timeline.length,1);
        const restricted = performance.now();
        const masked = await get<DetectionDetail>(route+'/'+bound.id,f.outsider);
        if (round) detail.push(performance.now()-restricted);
        assert.equal(masked.alert.contentAccess,'restricted');
      }
      t.diagnostic(`security detect alerts 500K ${mode} run=${run} list p95=${p95(search).toFixed(2)}ms, detail p95=${p95(detail).toFixed(2)}ms`);
      assert.ok(p95(search)<300);
      assert.ok(p95(detail)<100);
    }
  }
});

test('normalized DLP classification keeps worst-case 20k issue writes within the list budget',async t=>{
  const f = await issueFixture(t);
  const cards = Array.from({length:1170},(_,i)=>String(4000000000000000+i*7+1)).join(';').slice(0,20000);
  const encoded = Array.from({length:600},(_,i)=>Buffer.from('сборка '+i).toString('base64')+'x'.repeat(20)).join(' ​\n').slice(0,20000);
  const plain = 'Описание поставки на склад.\n'.repeat(800).slice(0,20000);
  const p95 = (values:number[]) => values.sort((a,b)=>a-b)[Math.ceil(values.length*0.95)-1]!;
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool,mode,['issues','security_detect_content']);
    for (const [label,description] of [['plain',plain],['cards',cards],['encoded',encoded]] as const) {
      for (let run=1;run<=3;run++) {
        const times:number[] = [];
        for (let i=0;i<20;i++) {
          const begin = performance.now();
          await response(await f.request(f.member,f.list,'POST',{title:'Поставка '+run+'-'+i,description}),201);
          times.push(performance.now()-begin);
        }
        t.diagnostic(`security detect create ${label} ${mode} run=${run} p95=${p95(times).toFixed(2)}ms`);
        assert.ok(p95(times)<300);
      }
    }
  }
});
