// @dataset-cache
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {test} from 'node:test';
import type {IssueForm,Page,QueryIssue} from '@taskcup/shared';
import {Client} from 'pg';
import {Observable} from 'rxjs';
import {createApp} from '../src/bootstrap';
import {dataset,key,tables,total} from './forms-card-dataset';
import {issueFixture,response} from './issues-fixture';
import {perfProject} from './perf-datasets';
import {analyzePerfTables} from './perf-stats';

type Statement={text:string;values:unknown[]};
type Plan={'Node Type':string;'Parent Relationship'?:string;'Relation Name'?:string;'Index Name'?:string;'Index Cond'?:string;'Plan Rows'?:number;Plans?:Plan[]};
type SearchPage=Page<QueryIssue> & {count:number};

function nodes(plan:Plan):Plan[] {
  return [plan,...(plan.Plans ?? []).flatMap(nodes)];
}

const readsIssues=(step:Plan)=>['issues','query_document_issue_rows'].includes(step['Relation Name'] ?? '');

function pagePath(plan:Plan):Plan[] {
  return [plan,...(plan.Plans ?? []).filter(step=>!['InitPlan','SubPlan'].includes(step['Parent Relationship'] ?? '')).flatMap(pagePath)];
}

// Resolving permission grants may sort a few catalogue rows in a subplan.
// The page itself and every step that reads issues must keep index order.
function unorderedSteps([root,...rest]:Plan[]) {
  const path=new Set(pagePath(root!));
  return [root!,...rest].filter(step=>step['Node Type']==='Sort' ? path.has(step) || nodes(step).some(readsIssues) :
    step['Node Type']==='Seq Scan' && readsIssues(step));
}

test('form response and search pages seek with stale and fresh statistics',async t=>{
  const statements=new AsyncLocalStorage<Statement[]>();
  let pending:Statement[]|undefined;
  const f=await issueFixture(t,async ()=>{
    const app=await createApp();
    app.useGlobalInterceptors({intercept(_context,next) {
      const request=pending;
      return request ? new Observable(subscriber=>statements.run(request,()=>next.handle().subscribe(subscriber))) : next.handle();
    }});
    return app;
  },dataset);
  const {pool}=f.db;
  const project=await perfProject(pool,key);
  await pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,f.viewer.id]);
  const query=Client.prototype.query;
  Client.prototype.query=function (this:Client,...args:unknown[]) {
    const [config,values]=args as [string | {text?:string;values?:unknown[]},unknown[]|undefined];
    const text=typeof config==='string' ? config : config?.text;
    if (text && /^\s*(SELECT|WITH|SET LOCAL (enable_|work_mem)|RESET enable_)/i.test(text))
      statements.getStore()?.push({text,values:(typeof config==='string' ? values : config.values) ?? values ?? []});
    return (query as (...rest:unknown[])=>unknown).apply(this,args);
  } as typeof query;
  t.after(()=>{Client.prototype.query=query;});

  async function capture(path:string) {
    const captured:Statement[]=[];
    pending=captured;
    try { return {raw:await f.request(f.viewer,path),captured}; }
    finally { pending=undefined; }
  }

  async function plans(statements:Statement[],matches:(text:string)=>boolean) {
    const client=await pool.connect();
    const plans:Plan[][]=[];
    try {
      await client.query('BEGIN');
      for (const {text,values} of statements) {
        if (/^(SET LOCAL (enable_|work_mem)|RESET enable_)/.test(text)) await client.query(text,values);
        if (!matches(text)) continue;
        const {rows:[result]}=await client.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (FORMAT JSON) '+text,values);
        plans.push(nodes(result!['QUERY PLAN'][0]!.Plan));
      }
      return plans;
    } finally {
      try { await client.query('ROLLBACK'); }
      finally { client.release(); }
    }
  }

  const path='/issues/'+key+'-'+total+'/forms?limit=50';
  async function read(cursor?:string) {
    const {raw,captured}=await capture(path+(cursor?'&cursor='+encodeURIComponent(cursor):''));
    const page=await response<Page<IssueForm>>(raw,200);
    assert.ok(captured.length>0 && captured.length<=12,`${captured.length} queries for a page`);
    const [plan,...extra]=await plans(captured,text=>text.includes('FROM issue_forms WHERE issue_id='));
    assert.ok(plan && !extra.length);
    const scan=plan.find(step=>step['Index Name']==='issue_forms_issue_page');
    const condition=scan?.['Index Cond'] ?? '';
    assert.ok(condition.includes('issue_id'),JSON.stringify(plan));
    if (cursor) assert.match(condition,/ROW\(created_at, id\) [<>]/);
    assert.ok(!plan.some(step=>step['Node Type']==='Sort' || step['Node Type']==='Seq Scan' && step['Relation Name']==='issue_forms'));
    return {page,queries:captured.length};
  }

  for (const mode of ['stale','fresh'] as const) await t.test(mode,async st=>{
    await analyzePerfTables(pool,mode,tables);
    await st.test('responses',async sub=>{
      const first=await read();
      assert.equal(first.page.items.length,50);
      assert.ok(first.page.nextCursor);
      const second=await read(first.page.nextCursor);
      assert.equal(second.page.items.length,5);
      assert.ok(!second.page.nextCursor);
      assert.equal(new Set([...first.page.items,...second.page.items].map(({id})=>id)).size,55);
      sub.diagnostic(`issue_forms_issue_page on both pages; ${first.queries} and ${second.queries} queries`);
    });
    const fields=[['formCount','form_count'],['openFormCount','open_form_count'],
      ['submittedFormCount','submitted_form_count'],['lockedFormCount','locked_form_count']] as const;
    for (const [field,column] of fields) await st.test(field,async sub=>{
      const q=`project = ${key} AND NOT ${field} = 1 ORDER BY ${field} DESC NULLS LAST`;
      const search='/query/search?'+new URLSearchParams({q,limit:'50',columns:field});
      async function searchPage(cursor?:string) {
        const {raw,captured}=await capture(search+(cursor?'&cursor='+encodeURIComponent(cursor):''));
        assert.ok(captured.length<=25,`${captured.length} statements for ${field}`);
        const [plan,countPlan,...extra]=await plans(captured,text=>text.includes(column) &&
          (text.includes('__taskcup_cursor') || text.includes('SELECT count(*)::int AS count FROM visible i')));
        assert.ok(plan && !extra.length);
        const index='issues_'+column;
        const condition=plan.find(step=>step['Index Name']===index)?.['Index Cond'] ?? '';
        assert.ok(condition.includes('project_id'),JSON.stringify(plan.filter(step=>step['Relation Name']==='issues' || step['Node Type']==='Sort')));
        if (cursor) assert.match(condition,/ROW\(/);
        assert.deepEqual(unorderedSteps(plan),[]);
        assert.ok(countPlan && !countPlan.some(step=>step['Node Type']==='Seq Scan' &&
          ['issues','query_document_issue_rows'].includes(step['Relation Name'] ?? '')),JSON.stringify(countPlan));
        const page=await response<SearchPage>(raw,200);
        assert.ok(page.count>=50_000 && page.items.length===50 && page.nextCursor);
        sub.diagnostic(`${index}; ${captured.length} statements; ${page.count} visible matches`);
        return {...page,nextCursor:page.nextCursor!};
      }
      const first=await searchPage();
      const second=await searchPage(first.nextCursor);
      assert.equal(first.count,second.count);
      assert.equal(new Set([...first.items,...second.items].map(({id})=>id)).size,100);
      const values=[...first.items,...second.items].map(item=>item.values?.[field]);
      assert.ok(values.every(value=>typeof value==='number' && value>1));
      assert.deepEqual(values,[...values].sort((a,b)=>Number(b)-Number(a)));
    });
  });
});
