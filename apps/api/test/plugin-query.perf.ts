import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {perfProject,perfSources,seedTransaction,seedPortion} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const count=200_000;
const tables=['issues','query_document_issue_rows','projects','project_members','customfield_definitions',
  'customfield_values','plugin_query_precomputations','plugin_installations','users'];
const samples=[
  {key:'line',name:'Индекс терминала',kind:'text',column:'text_value',exclude:'Терминал у аэропорта',
    value:"'Региональный терминал ' || (i.number % 72)::text"},
  {key:'description',name:'Примечание экспедитора',kind:'textarea',column:'text_value',exclude:'Вернуть брак поставщику',
    value:`CASE WHEN i.number % 61=0 THEN 'Назначена досмотровая комиссия'
      WHEN i.number % 41=0 THEN repeat('При повышении температуры требуется акт осмотра и подпись водителя. ',30) || i.number::text
      ELSE (ARRAY['Акт приёмки тары. ','Показания датчиков температуры. ','Согласование склада. '])[1+i.number%3]
        || repeat('Отгрузка разрешена. ',6+i.number%16) || (i.number % 132)::text END`},
  {key:'weight',name:'Вес тары',kind:'number',column:'number_value',exclude:0,
    value:"(30+(i.number % 279)::double precision/10.0)"},
  {key:'packing-day',name:'Дата сборки груза',kind:'date',column:'date_value',exclude:'2026-08-01',
    value:"DATE '2026-08-03'+(i.number % 80)"},
  {key:'docking-time',name:'Время подачи машины',kind:'datetime',column:'time_value',exclude:'2026-08-01T00:00:00.000Z',
    value:"TIMESTAMPTZ '2026-08-03 06:00Z'+(i.number % 132) * interval '17 minutes'"},
  {key:'invoice',name:'Ссылка на накладную',kind:'url',column:'text_value',exclude:'https://warehouse.example.test/retired',
    value:"'https://warehouse.example.test/invoice/' || (i.number % 191)::text"},
] as const;
const sqlTypes={text_value:'text',number_value:'double precision',date_value:'date',time_value:'timestamptz'};
const appKey='dock-office';

// Values of every app field live in four projects. The reader sees two of them, so a plan that walks
// a field's values in sort order meets many invisible issues, as on a real site.
const projectKeys=['DOCK','PORT','YARD','RAIL'];
const visibleKeys=['DOCK','PORT'];
const perProject=count/projectKeys.length;
const dataset:TestDataset={
  name:'pluginquery4',
  sources:[...perfSources,__filename],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,['issues']);
    for (const key of projectKeys) await seedPerfIssues(pool,key,perProject,{analyze:false});
  },
};

for (const mode of perfStatsModes()) {
  test('All app field storage kinds and app query membership meet p95 on 200k issues in partially visible projects ('+mode+')',async t=>{
    const f=await issueFixture(t,undefined,dataset);
    const project=await perfProject(f.db.pool,'DOCK');
    await disablePerfAutoAnalyze(f.db.pool,tables);
    const {rows:sites}=await f.db.pool.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1)',[projectKeys]);
    const allProjects=sites.map(site=>site.id);
    const visible=sites.filter(site=>visibleKeys.includes(site.key)).map(site=>site.id);
    await f.db.pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM unnest($2::uuid[]) id",[f.viewer.id,visible]);
    await f.db.pool.query('UPDATE issues SET assignee_id=$1 WHERE number % 997=0 AND project_id=ANY($2)',[f.viewer.id,allProjects]);
    const account=await f.db.pool.query<{id:string}>(`
      INSERT INTO users(name,email,service_account) VALUES('Сверка накладных',$1,true) RETURNING id`,
      ['dock-'+randomUUID()+'@service.invalid']);
    const installation=randomUUID();
    const credential=await f.db.pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
      VALUES($1,$2,'Маршрутизация',ARRAY['read'],now()+interval '30 days') RETURNING id`,
    [account.rows[0]!.id,createHash('sha256').update(randomUUID()).digest('hex')]);
    const functionKey='route';
    const fieldTypes=samples.map(sample=>({key:sample.key,name:sample.name,kind:sample.kind,title:{ru:sample.name,en:sample.key}}));
    const manifest={schemaVersion:1,kind:'remote',baseUrl:'https://warehouse.example.test',key:appKey,name:'Погрузочный терминал',
      author:'Логистика',version:'1.0.0',description:'Данные маршрутизации грузов',scopes:['read'],events:[],modules:[],
      queryFunctions:[{key:functionKey,arguments:['destination']}],fieldTypes:fieldTypes.map(({name:_,...type})=>type)};
    await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids)
      VALUES($1,$2,$3,true,$4,$5,$6::uuid[])`,[installation,appKey,manifest,account.rows[0]!.id,credential.rows[0]!.id,allProjects]);
    const routes:{name:string;q:string;expected:number}[]=[];
    // Expected totals come from the stored values of the projects the reader can see.
    const expected=async (field:string,condition:string,values:unknown[]=[])=>(await f.db.pool.query<{n:number}>(`
      SELECT count(*)::int AS n FROM issues i LEFT JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=$1
      WHERE i.project_id=ANY($2::uuid[]) AND (${condition})`,[field,visible,...values])).rows[0]!.n;
    for (const sample of samples) {
      const descriptor=fieldTypes.find(field=>field.key===sample.key)!;
      const {name,...type}=descriptor;
      const {rows:[entry]}=await f.db.pool.query<{id:string}>(`
        INSERT INTO customfield_definitions(name,kind,owner_project_id,plugin_type,plugin_revision)
        VALUES($1,$2,NULL,$3,1) RETURNING id`,
      [name,type.kind,{...type,pluginKey:appKey}]);
      await seedTransaction(async ({client})=>{
        for (let after=0;after<perProject;after+=seedPortion/projectKeys.length)
          await client.query(`INSERT INTO customfield_values(issue_id,field_id,value,${sample.column})
            SELECT i.id,$1,to_jsonb(val.value),val.value FROM issues i
            CROSS JOIN LATERAL (SELECT CASE WHEN i.number % 5=0 THEN $3::${sqlTypes[sample.column]} ELSE ${sample.value} END AS value) val
            WHERE i.project_id=ANY($2::uuid[]) AND i.number>$4 AND i.number<=$5 AND i.number % 17<>0`,
          [entry!.id,allProjects,sample.exclude,after,after+seedPortion/projectKeys.length]);
      });
      const field='cf['+entry!.id+']';
      const column='v.'+sample.column;
      const cast='$3::'+sqlTypes[sample.column];
      routes.push({name,q:`project = DOCK AND ${field} != ${JSON.stringify(sample.exclude)} ORDER BY ${field}`,
        expected:await expected(entry!.id,`i.project_id=$3 AND ${column}<>$4::${sqlTypes[sample.column]}`,[project.id,sample.exclude])});
      routes.push({name:name+' across visible projects',q:`${field} != ${JSON.stringify(sample.exclude)} ORDER BY ${field}`,
        expected:await expected(entry!.id,`${column}<>${cast}`,[sample.exclude])});
      if (sample.kind==='textarea') {
        const second='Назначена досмотровая комиссия';
        routes.push(
          {name:'Textarea exclusion descending',q:`${field} != ${JSON.stringify(second)} ORDER BY ${field} DESC`,
            expected:await expected(entry!.id,`${column}<>$3`,[second])},
          {name:'Textarea NOT IN with tie breaker',q:`${field} NOT IN (${JSON.stringify(sample.exclude)},${JSON.stringify(second)}) ORDER BY ${field}, key DESC`,
            expected:await expected(entry!.id,`${column}<>ALL($3::text[])`,[[sample.exclude,second]])},
          {name:'Textarea OR with another field',q:`(${field} != ${JSON.stringify(sample.exclude)} OR assignee IS EMPTY) ORDER BY ${field}, key`,
            expected:await expected(entry!.id,`${column}<>$3 OR i.assignee_id IS NULL`,[sample.exclude])},
          {name:'Textarea with a selective assignee',q:`assignee = currentUser() ORDER BY ${field}`,
            expected:await expected(entry!.id,'i.assignee_id=$3',[f.viewer.id])},
          {name:'Textarea present',q:`${field} IS NOT EMPTY ORDER BY ${field}`,expected:await expected(entry!.id,`${column} IS NOT NULL`)},
          {name:'Textarea including missing values',q:`project = DOCK ORDER BY ${field} DESC`,
            expected:await expected(entry!.id,'i.project_id=$3',[project.id])},
        );
      }
    }
    const args=JSON.stringify(['Северный терминал']);
    const hash=createHash('sha256').update(args).digest();
    await seedTransaction(async ({client})=>{
      await client.query(`INSERT INTO plugin_query_precomputations
        (installation_id,manifest_version,function_key,argument_hash,arguments,issue_ids,expires_at)
        SELECT $1,'1.0.0',$2,$3,$4,array_agg(id ORDER BY project_id,number),statement_timestamp()+interval '7 days'
        FROM issues WHERE project_id=ANY($5::uuid[]) AND number % 13=0`,[installation,functionKey,hash,args,allProjects]);
    });
    const recorded=async (projects:string[])=>(await f.db.pool.query<{n:number}>(
      'SELECT count(*)::int AS n FROM issues WHERE project_id=ANY($1::uuid[]) AND number % 13=0',[projects])).rows[0]!.n;
    const expression=appKey+'.'+functionKey+'("Северный терминал")';
    routes.push({name:'App query membership',q:`key IN ${expression} ORDER BY key`,expected:await recorded(visible)},
      {name:'Negated app query membership',q:`project = DOCK AND key NOT IN ${expression} ORDER BY key`,
        expected:perProject-await recorded([project.id])});
    await analyzePerfTables(f.db.pool,mode,tables);
    async function measure(name:string,budget:number,check:()=>Promise<void>) {
      await t.test(name,async()=>{
        const rounds:number[]=[];
        for (let round=1;round<=3;round++) {
          const timings:number[]=[];
          for (let n=0;n<23;n++) {
            const start=performance.now();
            await check();
            if (n>=3) timings.push(performance.now()-start);
          }
          timings.sort((a,b)=>a-b);
          const p95=timings[Math.ceil(timings.length*0.95)-1]!;
          console.log(mode,'run',round,name,'HTTP p95',p95.toFixed(2),'ms');
          rounds.push(p95);
        }
        assert.ok(rounds.every(p95=>p95<budget),name+' exceeded '+budget+' ms');
      });
    }
    for (const route of routes) {
      const path='/query/search?'+new URLSearchParams({q:route.q,limit:'50'});
      await measure(route.name,300,async()=>{
        const result=await response<{count:number;items:unknown[];nextCursor:string}>(await f.request(f.viewer,path),200);
        assert.equal(result.count,route.expected,route.q);
        assert.equal(result.items.length,50);
        assert.ok(result.nextCursor);
      });
    }
    await measure('Issue list',300,async()=>{
      const result=await response<{items:unknown[];nextCursor:string}>(await f.request(f.viewer,'/projects/'+project.id+'/issues?limit=50'),200);
      assert.equal(result.items.length,50);
      assert.ok(result.nextCursor);
    });
    await measure('Issue detail',100,async()=>{
      const issue=await response<{key:string}>(await f.request(f.viewer,'/issues/DOCK-14290'),200);
      assert.equal(issue.key,'DOCK-14290');
    });
  });
}
