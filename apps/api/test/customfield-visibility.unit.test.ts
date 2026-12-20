import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

const modules=join(__dirname,'../src/modules');
// Maintenance, the transfer itself and the content scanner work with hidden values and show none of them.
const internal=['customfields/optimizer.ts','customfields/plain-conversion.ts','customfields/rule-fields.ts','customfields/version-retirement.ts','customfields/withdrawals.ts','issues/screen-validation.ts',
  'peer-sync/project-environment-fields-unlisted.ts','peer-sync/project-environment-fields-values.ts','peer-sync/project-environment-held-values.ts','security-detect/correlation.ts','security-detect/retroscan.ts'];
// The rules of a project are held against the values it hides, and a refusal tells none of them.
const rules=['workflow/approval-sources.ts','workflow/rule-values.ts'];
// Their fields come from code that has checked them: the date types of dashboard/dates.ts and the project registry.
const checkedBefore=['dashboard/calendar-custom.ts','ide/index.ts'];

test('stored values of custom fields are read only next to a check that the field is in sight',()=>{
  const files=readdirSync(modules,{recursive:true,encoding:'utf8'}).filter(file=>file.endsWith('.ts'));
  const bare=files.filter(file=>{
    const text=readFileSync(join(modules,file),'utf8');
    return /\b(?:FROM|JOIN) customfield_values\b/u.test(text) && !text.includes('customfield_visible(');
  }).sort();
  assert.deepEqual(bare,[...internal,...rules,...checkedBefore].sort());
});

test('a rule reads a stored value only next to a check that somebody vouches for it',()=>{
  const files=readdirSync(join(modules,'workflow'),{recursive:true,encoding:'utf8'}).filter(file=>file.endsWith('.ts'));
  const reading=files.map(file=>['workflow/'+file,readFileSync(join(modules,'workflow',file),'utf8')] as const).filter(([,text])=>/\bcustomfield_values\b/u.test(text));
  assert.deepEqual(reading.filter(([,text])=>text.includes('customfield_value_known(')).map(([file])=>file).sort(),reading.map(([file])=>file).sort());
  assert.deepEqual(reading.map(([file])=>file).sort(),rules);
});
