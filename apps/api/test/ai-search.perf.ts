import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import type {AiSearchItem,Issue,Page} from '@taskcup/shared';
import {AiSearch} from '../src/modules/ai';
import {nearestEmbeddings} from '../src/modules/ai/semantic-index';
import {AiSimilarTasks} from '../src/modules/ai/similar-search';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const p95=(times:number[])=>times.sort((a,b)=>a-b)[Math.ceil(times.length*0.95)-1]!;

const dataset=perfIssues('AIWORK',200_000);
const model='a'.repeat(64);
const indexedDataset={
  ...dataset,name:dataset.name+'vectors',sources:[...dataset.sources,__filename],
  async build(pool:Pool) {
    await dataset.build(pool);
    const project=await perfProject(pool,'AIWORK');
    await disablePerfAutoAnalyze(pool,['ai_source_embeddings']);
    for (let start=0;start<50000;start+=1000) {
      await pool.query(`INSERT INTO ai_source_embeddings(source,source_id,model_key,fingerprint,embedding,probe)
        SELECT 'issue',i.id,$2,repeat('b',64),embedding::vector,(embedding||array_fill(0.0::float8,ARRAY[253]))::vector
        FROM issues i CROSS JOIN LATERAL (
          SELECT ARRAY[cos(i.number/100.0),sin(i.number/100.0),0.1::float8] AS embedding
        ) item WHERE i.project_id=$1 AND i.number>$3 AND i.number<=$4`,[project.id,model,start,start+1000]);
    }
  },
};

for (const stats of perfStatsModes()) test('AI union search and similar-candidate admission on 200k issues ('+stats+' statistics)',async t=>{
  const f=await issueFixture(t,undefined,indexedDataset);
  const project=await perfProject(f.db.pool,'AIWORK');
  const {rows:[counts]}=await f.db.pool.query<{total:number;hits:number}>(`SELECT count(*)::int AS total,
    count(*) FILTER (WHERE query_document @@ plainto_tsquery('pg_catalog.russian','накладную'))::int AS hits
    FROM issues WHERE project_id=$1`,[project.id]);
  assert.equal(counts?.total,200000);
  assert.ok(counts!.hits>=50000);
  await analyzePerfTables(f.db.pool,stats,['issues','projects','issue_remote_links','vcs_items','vcs_issue_links','ai_source_embeddings']);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['search','relatedResources'],monthlyUserCredits:10,monthlySiteCredits:100,
    provider:null,endpoint:null,model:null,embeddingModel:null,
  }),200);
  const similar=f.app.get(AiSimilarTasks);
  const semanticSearch=f.app.get(AiSearch);
  for (let run=1;run<=3;run++) {
    const reader=await f.user('Оператор доставки '+run);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project.id,reader.id]);
    const request=async (params:URLSearchParams)=>response<Page<AiSearchItem>>(await f.request(reader,'/ai/search?'+params),200);
    const query=new URLSearchParams({text:'накладную',limit:'30'});
    const first=await request(query);
    assert.equal(first.items.length,30);
    assert.ok(first.nextCursor);
    const cursor=new URLSearchParams({...Object.fromEntries(query),cursor:first.nextCursor});
    const searchTimes:number[]=[],candidateTimes:number[]=[],semanticTimes:number[]=[],indexTimes:number[]=[],cardTimes:number[]=[];
    for (let sample=0;sample<23;sample++) {
      const issueKey='AIWORK-'+(run*470+sample*1907);
      const start=performance.now();
      const page=await request(sample%2===0?query:cursor);
      assert.equal(page.items.length,30);
      assert.ok(page.nextCursor);
      if (sample%2===1) assert.notEqual(page.items[0]?.id,first.items[0]?.id);
      const afterSearch=performance.now();
      const candidate=await similar.prepare({id:reader.id,sysadmin:false,sessionId:''},issueKey,f.db.pool);
      assert.ok(Array.isArray(candidate.context) && candidate.context.length>1 && candidate.context.length<=33);
      const afterCandidate=performance.now();
      const actor={id:reader.id,sysadmin:false,sessionId:''};
      const semantic=await semanticSearch.candidates(actor,'накладную',undefined,f.db.pool);
      assert.ok(semantic.length>=20 && semantic.length<=38);
      await semanticSearch.verifyContext(actor,semantic,f.db.pool);
      const afterSemantic=performance.now();
      const indexed=await nearestEmbeddings(f.db.pool,model,[Math.cos(sample),Math.sin(sample),0.1],'issue');
      assert.ok(indexed.length>0);
      await semanticSearch.verifyContext(actor,indexed,f.db.pool);
      const afterIndex=performance.now();
      const card=await response<{key:string}>(await f.request(reader,'/issues/'+issueKey),200);
      assert.equal(card.key,issueKey);
      if (sample>=3) {
        searchTimes.push(afterSearch-start);
        candidateTimes.push(afterCandidate-afterSearch);
        semanticTimes.push(afterSemantic-afterCandidate);
        indexTimes.push(afterIndex-afterSemantic);
        cardTimes.push(performance.now()-afterIndex);
      }
    }
    const search=p95(searchTimes),candidates=p95(candidateTimes),semantic=p95(semanticTimes),index=p95(indexTimes),card=p95(cardTimes);
    t.diagnostic(stats+' run '+run+' search p95 '+search.toFixed(2)+' ms, candidates p95 '+candidates.toFixed(2)+
      ' ms, semantic shortlist and verification p95 '+semantic.toFixed(2)+' ms, 50k cached vectors with ACL p95 '+
      index.toFixed(2)+' ms, card p95 '+card.toFixed(2)+' ms');
    assert.ok(search<300,'Unified search exceeded 300 ms');
    assert.ok(candidates<300,'Similar-issue candidate selection exceeded 300 ms');
    assert.ok(semantic<300,'Semantic search candidate selection and verification exceeded 300 ms');
    assert.ok(semantic+index<300,'Semantic search candidate selection and indexed retrieval exceeded 300 ms');
    assert.ok(card<100,'Issue detail exceeded 100 ms');
  }
});

for (const stats of perfStatsModes()) test('Restricted search without matches on 200k issues ('+stats+')',async t=>{
  const f=await issueFixture(t,undefined,{...dataset,sources:[...dataset.sources,__filename]});
  for (let i=0;i<40;i++) await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить накладную '+i}),201);
  await analyzePerfTables(f.db.pool,stats,['issues','projects','issue_remote_links','vcs_items','vcs_issue_links']);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['search'],monthlyUserCredits:10,monthlySiteCredits:100,
    provider:null,endpoint:null,model:null,embeddingModel:null,
  }),200);
  const search=async (text:string)=>response<Page<AiSearchItem>>(await f.request(f.member,'/ai/search?'+
    new URLSearchParams({text,limit:'30'})),200);
  for (let run=1;run<=3;run++) {
    const timings:number[]=[],hiddenTimings:number[]=[];
    for (let sample=0;sample<23;sample++) {
      const dense=await search('накладную');
      assert.equal(dense.items.length,30);
      const started=performance.now();
      const sparse=await search('несуществующийтермин');
      if (sample>=3) timings.push(performance.now()-started);
      assert.deepEqual(sparse,{items:[],nextCursor:null});
      const hiddenStarted=performance.now();
      const hidden=await search('маршрута');
      if (sample>=3) hiddenTimings.push(performance.now()-hiddenStarted);
      assert.deepEqual(hidden,{items:[],nextCursor:null});
    }
    const elapsed=p95(timings);
    const hidden=p95(hiddenTimings);
    t.diagnostic(stats+' run '+run+' restricted no matches p95 '+elapsed.toFixed(2)+' ms, hidden-only p95 '+hidden.toFixed(2)+' ms');
    assert.ok(elapsed<200,'Restricted search without matches exceeded 200 ms');
    assert.ok(hidden<200,'Restricted search with only hidden matches exceeded 200 ms');
  }
});
