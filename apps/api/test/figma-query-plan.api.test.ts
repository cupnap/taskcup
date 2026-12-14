// @dataset-cache
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {pluginManifestSchema} from '@taskcup/shared';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {insertApiToken,insertServiceAccount} from '../src/modules/tokens';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';
import {crossProjectQueryDataset,planTables} from './query-plan-dataset';
import {captureStatements,explain,isPageStatement,isCountStatement,nodes,sharedBlocks,unboundedPageSorts,type PlanNode} from './query-plan-inspection';
import {issueHeapBlocks,updatedPageReadBudget,updatedPageReadProblem,updatedPageShapeProblems} from './updated-page-plan-budget';

const pageSize=50;
const statusPredicates={
  ready:'number%23 IN (4,9)',
  complete:'number%29=3',
  none:'number%61 IN (7,8,9)',
  changed:'number%31 IN (12,21)',
  unavailable:'number%107=10',
};
const baseTables=[...planTables,'plugin_query_precomputations','plugin_installations'];

test('Figma status uses cached membership and ordered issue pages on 200,000 issues',async t=>{
  const f=await issueFixture(t,undefined,crossProjectQueryDataset);
  const {pool}=f.db;
  await disablePerfAutoAnalyze(pool,baseTables);
  const {rows:projects}=await pool.query<{id:string;key:string}>(`
    SELECT id,key FROM projects WHERE key IN ('NORTH','SOUTH','PORT','VAULT') ORDER BY key`);
  const visible=projects.filter(project=>project.key==='NORTH'||project.key==='PORT');
  const readable=visible.map(project=>project.id);
  const scoped=projects.map(project=>project.id);
  await pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM unnest($2::uuid[]) id",[f.viewer.id,readable]);
  const manifest=pluginManifestSchema.parse(JSON.parse(readFileSync(resolve(__dirname,'../../../plugins/figma/taskcup/manifest.json'),'utf8')));
  assert.ok(manifest.queryFunctions?.some(item=>item.key==='design-status'));
  const installation=randomUUID();
  await f.db.transaction(async ({client})=>{
    const account=await insertServiceAccount(client,'Синхронизация макетов');
    const token=await insertApiToken(client,account.id,'Figma',['read'],1,'trk_'+randomBytes(32).toString('base64url'));
    await client.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids)
      VALUES($1,$2,$3,true,$4,$5,$6)`,[installation,manifest.key,manifest,account.id,token.id,scoped]);
  });
  const expected=new Map<string,number>();
  for (const [status,predicate] of Object.entries(statusPredicates)) {
    const args=JSON.stringify([status]);
    const hash=createHash('sha256').update(args).digest();
    await pool.query(`
      INSERT INTO plugin_query_precomputations(installation_id,manifest_version,function_key,argument_hash,arguments,issue_ids,expires_at)
      SELECT $1,$2,'design-status',$3,$4,array_agg(id),now()+interval '1 day' FROM issues
      WHERE project_id=ANY($5) AND ${predicate}`,[installation,manifest.version,hash,args,scoped]);
    const {rows:[result]}=await pool.query<{total:number}>(`
      SELECT count(*)::int AS total FROM issues WHERE project_id=ANY($1) AND deleted_at IS NULL AND (${predicate})`,[readable]);
    expected.set(status,result!.total);
  }

  // Give the same issues a core catalogue value to compare equivalent exclusions.
  const priority='На проверку макетов';
  await maintenanceTransaction(pool, async client => {
    // This one-time fixture update is separate from the measured query paths.
    await client.query("SET LOCAL statement_timeout='15min'");
    await client.query(`
      WITH marker AS (INSERT INTO issue_priorities(name,position) VALUES($1,6) RETURNING id)
      UPDATE issues SET priority_id=marker.id FROM marker WHERE project_id=ANY($2) AND (${statusPredicates.ready})`, [priority, scoped]);
  });
  const {rows:[edited]}=await pool.query<{id:string}>(`
    UPDATE issues SET updated_at='2030-10-12T19:44:00Z' WHERE project_id=$1 AND number=173 RETURNING id`,[readable[0]]);
  const capture=captureStatements(t);
  const figma='key NOT IN figma.design-status("ready") ORDER BY updated DESC';
  const core=`priority NOT IN ("${priority}") ORDER BY updated DESC`;
  await pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[edited!.id]);
  const deleted=await checkPage(figma,false,undefined,'updated');
  assert.ok(deleted.page.items.every(({id})=>id!==edited!.id),'the updated issue disappears when trashed');
  await pool.query("UPDATE issues SET deleted_at=NULL,updated_at='2030-10-12T19:45:00Z' WHERE id=$1",[edited!.id]);
  const {rows:[totals]}=await pool.query<{exclusion:number}>(`SELECT count(*)::int AS exclusion FROM issues
    WHERE project_id=ANY($1) AND deleted_at IS NULL AND NOT (${statusPredicates.ready})`,[readable]);

  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,baseTables);
    await t.test(mode+' wide negation sorted by updated shares the core priority exclusion plan',async()=>{
      const first=await checkPage(figma,false,undefined,'updated');
      const next=await checkPage(figma,false,first.page.nextCursor!,'updated');
      const coreFirst=await checkPage(core,false,undefined,'core');
      const coreNext=await checkPage(core,false,coreFirst.page.nextCursor!,'core');
      for (const [actual,reference] of [[first,coreFirst],[next,coreNext]] as const) {
        assert.deepEqual(actual.page.items,reference.page.items);
        assert.equal(actual.page.count,totals!.exclusion);
        assert.equal(reference.page.count,totals!.exclusion);
        const scan=issuePageScan(actual.plan), baseline=issuePageScan(reference.plan);
        console.log(`${mode} ${scan.type}: shared buffers Figma ${scan.blocks}, core priority ${baseline.blocks}`+
          ` (whole query including filters: ${sharedBlocks(actual.plan)}/${sharedBlocks(reference.plan)})`);
        assert.equal(scan.type,baseline.type);
        assert.deepEqual(scan.indexes,baseline.indexes);
        assert.equal(scan.rows,baseline.rows);
        assert.ok(scan.blocks<=baseline.blocks,`issue scan used ${scan.blocks} buffers against the core budget ${baseline.blocks}`);
      }
      const {rows}=await pool.query<{id:string}>(`SELECT id FROM issues WHERE project_id=ANY($1)
        AND deleted_at IS NULL AND NOT (${statusPredicates.ready})
        ORDER BY updated_at DESC,id DESC LIMIT $2`,[readable,2*pageSize]);
      assert.deepEqual([...first.page.items,...next.page.items].map(({id})=>id),rows.map(({id})=>id));
      assert.equal(first.page.items[0]?.id,edited!.id,'the restored issue returns at the top after its latest edit');
    });
    await t.test(mode+' membership sorted by updated',async()=>{
      const q='key IN figma.design-status("ready") ORDER BY updated DESC';
      const first=await checkPage(q,false,undefined,'membership');
      const next=await checkPage(q,false,first.page.nextCursor!,'membership');
      for (const {page} of [first,next]) assert.equal(page.count,expected.get('ready'));
      const {rows}=await pool.query<{id:string}>(`SELECT id FROM issues WHERE project_id=ANY($1)
        AND deleted_at IS NULL AND (${statusPredicates.ready})
        ORDER BY updated_at DESC,id DESC LIMIT $2`,[readable,2*pageSize]);
      assert.deepEqual([...first.page.items,...next.page.items].map(({id})=>id),rows.map(({id})=>id));
    });
    await t.test(mode,async()=>{
      for (const status of expected.keys()) {
        const expression='figma.design-status("'+status+'")';
        await checkPage('key IN '+expression+' ORDER BY key',false);
        await checkPage('project = NORTH AND key NOT IN '+expression+' ORDER BY key DESC',true);
        const {result,statements}=await capture(()=>f.request(f.viewer,
          '/query/count?'+new URLSearchParams({q:'key IN '+expression})));
        const body=await response<{count:number}>(result,200);
        assert.equal(body.count,expected.get(status),status);
        const counted=await explain(pool,statements,true,isCountStatement);
        assert.equal(counted.length,1);
        const plan=counted.flatMap(({plan})=>[...nodes(plan)]);
        assertNoHeapScans(plan,status+' count');
        assertCached(plan,status+' count');
      }
    });
  }

  async function checkPage(q:string,negative:boolean,cursor?:string,kind:'updated'|'membership'|'core'|'indexed'='indexed') {
    const params=new URLSearchParams({q,limit:String(pageSize),...(cursor && {cursor})});
    const {result,statements}=await capture(()=>f.request(f.viewer,'/query/search?'+params));
    if (!result.ok) {
      const plans=await explain(pool,statements,false,isPageStatement);
      for (const {plan} of plans) console.log('Figma page plan on error: '+JSON.stringify(plan));
    }
    const page=await response<{items:{id:string;key:string}[];nextCursor:string|null;count:number}>(result,200);
    assert.equal(page.items.length,pageSize);
    assert.ok(page.nextCursor);
    assert.ok(page.items.every(({key})=>negative?key.startsWith('NORTH-'):/^(NORTH|PORT)-/.test(key)));
    assert.ok(statements.length<=30,'bounded number of search statements');
    const plans=await explain(pool,statements,true,kind==='indexed' ? isPageStatement : undefined);
    const pages=plans.filter(({statement})=>isPageStatement(statement.sql));
    assert.equal(pages.length,1);
    const plan=pages[0]!.plan;
    if (kind==='indexed' || kind==='membership') assertNoHeapScans([...nodes(plan)],q);
    if (kind==='indexed') {
      assert.deepEqual(unboundedPageSorts(plan,200_000,pageSize).map(node=>node['Sort Key']),[],q);
    } else {
      const observed=plans.map(({plan})=>plan);
      const budget=updatedPageReadBudget(await issueHeapBlocks(pool));
      assert.deepEqual(updatedPageShapeProblems(q,observed,pageSize),[]);
      assert.equal(updatedPageReadProblem(q,observed,budget),undefined);
      assert.ok(!statements.some(({sql})=>sql.includes('query_plugin_issue_order')),
        'search must not read or probe a plugin ordering projection');
    }
    if (kind!=='core') assertCached([...nodes(plan)],q);
    return {plan,page};
  }
});

function assertNoHeapScans(plan:PlanNode[],label:string) {
  const scans=plan.filter(node=>node['Actual Loops'] && node['Node Type']==='Seq Scan' &&
    planTables.some(table=>table===node['Relation Name']));
  assert.deepEqual(scans.map(node=>node['Relation Name']),[],label);
  const indexes=plan.filter(node=>node['Actual Loops']).flatMap(node=>node['Index Name']?[node['Index Name']]:[]);
  assert.ok(indexes.some(index=>/^(issues_|query_document_issue_rows_|query_compact_|boards_visible_issue_lookup$)/.test(index)),
    label+' indexes: '+indexes.join(', '));
}

function assertCached(plan:PlanNode[],label:string) {
  const cache=plan.filter(node=>node['Actual Loops'] && node['Relation Name']==='plugin_query_precomputations');
  assert.equal(cache.length,1,label);
  assert.equal(cache[0]!['Actual Loops'],1,label);
}

function issuePageScan(plan:PlanNode) {
  const scans=[...nodes(plan)].filter(node=>node['Actual Loops'] && node['Relation Name']==='issues');
  assert.equal(scans.length,1,'one issue scan supplies the wide sorted page');
  const scan=scans[0]!;
  assert.equal(scan['Actual Loops'],1);
  const indexes=[...nodes(scan,true)].filter(node=>node['Index Name']);
  // Bitmap scans expose issue heap blocks directly. For a sequential scan,
  // subtract the filter subplans included in the scan's shared buffers.
  const subplans=(scan.Plans??[]).filter(node=>node['Parent Relationship']==='SubPlan' || node['Parent Relationship']==='InitPlan');
  const blocks=scan['Node Type']==='Bitmap Heap Scan'
    ? (scan['Exact Heap Blocks']??0)+(scan['Lossy Heap Blocks']??0)+indexes.reduce((sum,node)=>sum+sharedBlocks(node),0)
    : sharedBlocks(scan)-subplans.reduce((sum,node)=>sum+sharedBlocks(node),0);
  return {type:scan['Node Type'],rows:scan['Actual Rows'],blocks,indexes:indexes.map(node=>node['Index Name'])};
}
