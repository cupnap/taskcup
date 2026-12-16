import assert from 'node:assert/strict';
import test from 'node:test';
import {ESLint} from 'eslint';

const rule='imports/zod-prototype-keys';
const lint=new ESLint({ruleFilter:({ruleId})=>ruleId===rule});

test('import schemas reject Object.prototype keys, including shared shapes and extensions',async()=>{
  const keys=Object.getOwnPropertyNames(Object.prototype);
  const fields=keys.map(key=>'["'+key+'"]:text').join(',');
  const code=`import {z} from 'zod';
    const text=z.string().nullish();
    const shape={${fields}};
    z.object(shape).extend({toString:z.string().optional()});
    const safe=z.object({afterText:text});
    const payload={toString:'display value'};`;
  const filePath='apps/api/src/modules/peer-sync/providers/jira-project-history.ts';
  const [result]=await lint.lintText(code,{filePath});
  assert.deepEqual(result.messages.map(m=>m.messageId),Array(keys.length+1).fill('inherited'));
  for(const path of ['apps/api/src/modules/import/providers/fields.ts','packages/shared/src/modules/import/catalog.ts'])
    assert.equal((await lint.calculateConfigForFile(path)).rules[rule][0],2);
});
