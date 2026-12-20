import assert from 'node:assert/strict';
import test from 'node:test';
import {ESLint} from 'eslint';

const rule='sources/labels';
const lint=new ESLint({ruleFilter:({ruleId})=>ruleId===rule});
const providers='apps/api/src/modules/peer-sync/providers/';

test('source providers hand issue labels over through sourceLabels',async()=>{
  const code=`import {sourceLabels} from './source-labels';
    const names=['stock'];
    export const cut={id:'1',availability:'available',labels:names.slice(0,30)};
    export const raw={id:'1',availability:'available',labels:names};
    export const none={id:'1',availability:'available',labels:[]};
    export const shared={id:'1',availability:'available',...sourceLabels(names)};
    export const selection={labels:{selection:'id name'}};`;
  const [result]=await lint.lintText(code,{filePath:providers+'github-issues.ts'});
  assert.deepEqual(result.messages.map(m=>[m.messageId,m.line]),[['direct',3],['direct',4]]);
  assert.equal((await lint.calculateConfigForFile(providers+'linear-issues.ts')).rules[rule][0],2);
  assert.equal((await lint.calculateConfigForFile(providers+'jira-project-issues.ts')).rules[rule][0],0,
    'Jira labels are checked by the import itself');
});
