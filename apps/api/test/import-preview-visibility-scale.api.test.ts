import assert from 'node:assert/strict';
import {test} from 'node:test';
import {importJobSchema} from '@taskcup/shared';
import {captureStatements} from './import-plan-capture';
import {issueFixture, response} from './issues-fixture';
import {submit, settle} from './import-preview-fixture';

test('Opening a ready preview of 12 000 matches rechecks them as one set and counts work items hidden anywhere in it', {timeout:1_800_000},async t => {
  const f = await issueFixture(t);
  const n = 12_000;
  const document = (title:string) => ({source:{id:'erp-склад'},issues:Array.from({length:n},(_,index) =>
    ({sourceId:'r-'+index,title:title+' № '+(4875+index)}))});
  const imported = await settle(f,f.member,await submit(f,f.member,document('Накладная'),'json','import'));
  assert.equal(imported.created,n);
  const url = await submit(f,f.member,document('Уточнённая накладная'),'json','preview');
  assert.deepEqual((await settle(f,f.member,url)).sourcePlan,{create:0,update:n,skip:0,possible:0});
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
  await f.db.pool.query(`UPDATE issues SET security_level_id=$1 WHERE id IN (SELECT issue_id FROM import_issue_sources
    WHERE project_id=$2 AND source LIKE 'export:%' AND split_part(source,':id:r-',2)=ANY($3::text[]))`,[level!.id,f.main.id,['50','10500','11990']]);
  const read = await captureStatements(async () => importJobSchema.parse(await response(await f.request(f.member,url),200)));
  const rechecks = read.statements.filter(({text}) => /import_job_source_matches|WITH project_grant AS MATERIALIZED|wanted\(id,project_id\)/.test(text));
  t.diagnostic(JSON.stringify({plan:read.value.sourcePlan,rechecks:rechecks.length}));
  assert.deepEqual(read.value.sourcePlan,{create:3,update:n-3,skip:0,possible:0});
  assert.equal(read.value.sourceWarnings.length,99);
  assert.equal(rechecks.length,2,'Ready preview rechecks the full plan and its sample in two queries');
});
