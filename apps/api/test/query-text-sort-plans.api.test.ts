// @dataset-cache
import assert from 'node:assert/strict';
import test from 'node:test';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture,response} from './issues-fixture';
import {perfSources,seedPortion} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';
import {captureStatements, explain, sharedBlocks} from './query-plan-inspection';

const projects=['CARGO','HARBOR','ROUTES','TRAINS'];
const perProject=50_000;
const tables=['issues','projects','project_members','customfield_definitions','customfield_values','users'];
// Long values are incompressible, so each one takes the pages that its length says.
const value=`CASE WHEN i.number % 6=0 THEN 'Примечание экспедитора '||(i.number % 500)::text
  ELSE (SELECT string_agg(md5(i.id::text||g::text),' ') FROM generate_series(1,CASE WHEN i.number % 3=0 THEN 60 ELSE 20 END) g) END`;
const fields={textarea:'Длинное примечание',text:'Краткое примечание'} as const;

const dataset={
  name:'textsortplans',
  sources:[...perfSources,__filename],
  async build(pool:Pool) {
    await disablePerfAutoAnalyze(pool,tables);
    for (const key of projects) await seedPerfIssues(pool,key,perProject,{analyze:false});
    for (const [kind,name] of Object.entries(fields)) {
      const {rows:[field]}=await pool.query<{id:string}>(
        'INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES($1,$2,NULL) RETURNING id',[name,kind]);
      for (let after=0;after<perProject;after+=seedPortion/projects.length)
        await pool.query(`INSERT INTO customfield_values(issue_id,field_id,value,text_value)
          SELECT i.id,$1,to_jsonb(v.x),v.x FROM issues i CROSS JOIN LATERAL (
            SELECT ${kind==='text'?`'Короткое '||(i.number % 500)::text`:value} AS x) v
          WHERE i.number>$2 AND i.number<=$3 AND i.number % 17<>0`,[field!.id,after,after+seedPortion/projects.length]);
    }
  },
};

const excluded='"Примечание экспедитора 6"';
type Reader='viewer'|'member';
// Measured on the code before the app field types
// with this dataset and these queries: matching issues, and the larger shared buffers of two runs
// before and after ANALYZE: the planner picks between two plans for some queries from one sample to the next.
type Base={count:number;stale:number;fresh:number};
const cases:[label:string,reader:Reader,query:(cf:string)=>string,long:Base,short:Base][]=[
  ['small project reader','viewer',cf=>`ORDER BY ${cf}`,
    {count:30,stale:31128,fresh:32239},{count:30,stale:9288,fresh:32239}],
  ['small project reader, present values','viewer',cf=>`${cf} IS NOT EMPTY ORDER BY ${cf}`,
    {count:30,stale:57617,fresh:60306},{count:30,stale:14393,fresh:60306}],
  ['small project, descending','viewer',cf=>`project = SHIP ORDER BY ${cf} DESC`,
    {count:30,stale:30899,fresh:32237},{count:30,stale:9287,fresh:32237}],
  ['selective assignee','member',cf=>`assignee = currentUser() ORDER BY ${cf}`,
    {count:16,stale:63597,fresh:28392},{count:16,stale:41894,fresh:28326}],
  ['selective assignee with exclusion','member',cf=>`assignee = currentUser() AND ${cf} != ${excluded} ORDER BY ${cf}`,
    {count:16,stale:90289,fresh:56459},{count:16,stale:46999,fresh:56393}],
  ['wide exclusion, descending','member',cf=>`${cf} != ${excluded} ORDER BY ${cf} DESC`,
    {count:94084,stale:105457,fresh:108411},{count:94148,stale:14395,fresh:60306}],
  ['one large project','member',cf=>`project = CARGO ORDER BY ${cf}`,
    {count:50000,stale:91085,fresh:95351},{count:50000,stale:9289,fresh:32237}],
  ['small project reader, exclusion','viewer',cf=>`${cf} != ${excluded} ORDER BY ${cf}`,
    {count:30,stale:57617,fresh:60306},{count:30,stale:14393,fresh:60306}],
  ['small project, exclusion','viewer',cf=>`project = SHIP AND ${cf} != ${excluded} ORDER BY ${cf}`,
    {count:30,stale:57616,fresh:60304},{count:30,stale:14392,fresh:60304}],
  ['small project reader, NOT IN','viewer',cf=>`${cf} NOT IN (${excluded},"x") ORDER BY ${cf}, key DESC`,
    {count:30,stale:57618,fresh:60307},{count:30,stale:14394,fresh:60307}],
  ['wide OR','member',cf=>`(${cf} != ${excluded} OR assignee IS EMPTY) ORDER BY ${cf}`,
    {count:96108,stale:195559,fresh:193868},{count:96108,stale:46999,fresh:88532}],
  ['text match in one project','member',cf=>`project = CARGO AND ${cf} ~ "экспедитора" ORDER BY ${cf}`,
    {count:7843,stale:54704,fresh:56039},{count:0,stale:4236,fresh:4235}],
  ['one issue by key','member',cf=>`key = CARGO-12 AND ${cf} != ${excluded} ORDER BY ${cf}`,
    {count:1,stale:85847,fresh:88534},{count:1,stale:42623,fresh:88534}],
];

type Page={count:number;items:{id:string}[]};

test('ordering by long text costs no more than on the base code, before and after ANALYZE',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  // Keep the search deadline while measuring its execution plans separately.
  const timeout=process.env.QUERY_TIMEOUT_MS;
  process.env.QUERY_TIMEOUT_MS='5000';
  t.after(()=>{ if (timeout===undefined) delete process.env.QUERY_TIMEOUT_MS; else process.env.QUERY_TIMEOUT_MS=timeout; });
  const {pool}=f.db;
  await disablePerfAutoAnalyze(pool,tables);
  const ids=Object.fromEntries((await pool.query<{name:string;id:string}>(
    'SELECT name,id FROM customfield_definitions WHERE name=ANY($1::text[])',[Object.values(fields)])).rows.map(row=>[row.name,row.id]));
  await pool.query(`INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key IN ('CARGO','HARBOR')`,[f.member.id]);
  await pool.query(`UPDATE issues SET assignee_id=$1 WHERE number % 6007=0 AND project_id IN (SELECT id FROM projects WHERE key=ANY($2))`,
    [f.member.id,projects]);
  const ship:string[]=[];
  for (let n=0;n<30;n++) ship.push((await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Груз '+n}),201)).id);
  for (const name of Object.values(fields))
    await pool.query(`INSERT INTO customfield_values(issue_id,field_id,value,text_value)
      SELECT id,$1,to_jsonb('Склад '||id::text),'Склад '||id::text FROM unnest($2::uuid[]) id`,[ids[name],ship]);

  const capture = captureStatements(t);
  const failures:string[]=[];
  for (const statistics of ['stale','fresh'] as const) {
    if (statistics==='fresh') await pool.query('ANALYZE '+tables.join(','));
    for (const [label,reader,query,...expected] of cases) for (const [index,name] of Object.values(fields).entries()) {
      const base=expected[index]!;
      const {result,statements}=await capture(async()=>response<Page>(
        await f.request(f[reader],'/query/search?'+new URLSearchParams({q:query('cf['+ids[name]+']'),limit:'50'})),200));
      const plans=await explain(pool,statements,true,sql=>/\bcustomfield_values\b/.test(sql));
      const buffers=plans.reduce((sum,{plan})=>sum+sharedBlocks(plan),0);
      console.log('PLAN',statistics,label,name,'count',result.count,'statements',plans.length,'buffers',buffers,'base',base[statistics]);
      if (result.count!==base.count || result.items.length!==Math.min(50,base.count) || plans.length!==1 || buffers>base[statistics]*1.2)
        failures.push(`${statistics} ${label}, ${name}: ${result.count} issues of ${base.count}, ${plans.length} statements, ${buffers} buffers, ${base[statistics]} on the base`);
    }
  }
  assert.deepEqual(failures,[]);
});
