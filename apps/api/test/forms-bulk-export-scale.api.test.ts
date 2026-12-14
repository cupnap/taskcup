import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {FormExportJob, FormTemplate, Issue} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {waitForExport, getWorkbook, workbookPart, getSheet} from './form-export-fixture';

test('queued XLSX exports 5,000 visible submitted responses and stores spreadsheet input as text',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Контрольная накладная'}),201);
  const title=randomUUID(),note=randomUUID();
  const forms='/projects/'+f.main.id+'/forms';
  const form=await response<FormTemplate>(await f.request(f.admin,forms,'POST',{
    name:'Входной контроль поставок',typeId:issue.typeId,fields:[
      {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:note,label:'=Сообщение перевозчика',kind:'textarea'},
    ],
  }),201);
  const formulas=[
    '=HYPERLINK("https://example.test","накладная")','　=2+2','\t=3+3','@SUM(A1)','+7',"-cmd|' /C calc'!A0",
    '\r=4+4','＝5+5','\u0007\u001b\u200b=6+6','Строка 1\r\nСтрока 2',
  ];
  const {rowCount}=await f.db.pool.query(`
    WITH seeded AS (
      INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,labels)
      SELECT i.project_id,10000+n,'Накладная № '||n,i.type_id,i.status_id,i.priority_id,i.author_id,
        CASE WHEN n=5001 THEN ARRAY['пропустить'] ELSE ARRAY['экспорт'] END
      FROM issues i CROSS JOIN generate_series(1,5002) n WHERE i.id=$1
      RETURNING id,number,title
    )
    INSERT INTO issue_forms(issue_id,template_id,name,description,fields,answers,status,lock_on_submit)
    SELECT i.id,t.id,t.name,t.description,t.fields,jsonb_build_object($3::text,i.title,$4::text,
      CASE WHEN i.number BETWEEN 10001 AND 10010 THEN ($5::text[])[i.number::int-10000]
        WHEN i.number=15001 THEN 'ЗАПИСЬ ВНЕ ФИЛЬТРА' WHEN i.number=15002 THEN 'ЗАКРЫТАЯ ЗАПИСЬ'
        ELSE repeat('Товар принят. ',20) END),'submitted',false
    FROM seeded i CROSS JOIN form_templates t WHERE t.id=$2`,[issue.id,form.id,title,note,formulas]);
  assert.equal(rowCount,5002);
  const {rows:[level]}=await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытый контроль',ARRAY['user:'||$2]) RETURNING id`,[f.main.id,f.member.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND number=15002',[level!.id,f.main.id]);
  const route=forms+'/exports';
  const input={templateId:form.id,tql:'labels = "экспорт"',language:'ru'};
  await rejected(await f.request(f.viewer,route,'POST',input),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,route,'POST',{templateId:'мусор'}),400,'INVALID_INPUT');
  const queued=await response<FormExportJob>(await f.request(f.admin,route,'POST',input),202);
  assert.equal(queued.state,'queued','the request enqueues an actual background export');
  const {rows:[audit]}=await f.db.pool.query<{action:string;route:string}>(`
    SELECT action,route FROM audit_entries WHERE object_id=$1 AND project_id=$2`,[queued.id,f.main.id]);
  assert.deepEqual(audit,{action:'forms.manage',route:'/projects/:projectId/forms/exports'});
  const job=await waitForExport(f,route,queued);
  assert.equal(job.state,'completed',JSON.stringify(job));
  await rejected(await f.request(f.admin,route,'POST',{tql:'malformed + filter'}),400,'TQL_INVALID');
  await rejected(await f.request(f.admin,route+'/мусор/file'),400,'INVALID_INPUT');
  const download=route+'/'+job.id+'/file';
  const workbook=await getWorkbook(await f.request(f.admin,download));
  const sheet=workbookPart(workbook);
  assert.equal([...sheet.matchAll(/Накладная № \d+/g)].length,5000);
  const styles=workbookPart(workbook,'xl/styles.xml');
  const cellFormats=[.../<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)![1]!.matchAll(/<xf\s+([^>]+)/g)];
  const textCells=[...sheet.matchAll(/<c r="([A-Z]+\d+)"(?: s="(\d+)")? t="inlineStr"><is><t xml:space="preserve">([^<]*)<\/t>/g)];
  const quoted=(value:string,bold=false)=>{
    const cell=textCells.find(cell=>cell[3]===value);
    assert.ok(cell,'exact literal text expected: '+JSON.stringify(value));
    const format=cellFormats[Number(cell[2]??0)]?.[1]??'';
    assert.match(format,/\bquotePrefix="1"/);
    if (bold) assert.match(format,/\bfontId="1"/);
  };
  quoted('=Сообщение перевозчика',true);
  for (const value of [...formulas.slice(0,2),'=3+3',...formulas.slice(3,6),'=4+4','＝5+5','=6+6']) quoted(value);
  assert.ok(textCells.some(cell=>cell[3]==='Строка 1\nСтрока 2'));
  assert.doesNotMatch(sheet,/<f\b|ЗАПИСЬ ВНЕ ФИЛЬТРА|ЗАКРЫТАЯ ЗАПИСЬ/);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND number=10001',[level!.id,f.main.id]);
  const restricted=await getSheet(await f.request(f.admin,download));
  assert.equal([...restricted.matchAll(/Накладная № \d+/g)].length,4999);
  assert.doesNotMatch(restricted,/HYPERLINK/);
  const rule={name:'Ограничить выгрузку',blocks:['export'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  await rejected(await f.request(f.admin,download),403,'POLICIES_EXPORT_DENIED');
  await rejected(await f.request(f.admin,route,'POST',input),403,'POLICIES_EXPORT_DENIED');
});
