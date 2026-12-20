import assert from 'node:assert/strict';
import test from 'node:test';
import {ESLint} from 'eslint';

const rule='sources/assignees';
const lint=new ESLint({ruleFilter:({ruleId})=>ruleId===rule});

test('source providers do not drop the assignees after the first one',async()=>{
  const code=`import {shareAssignees} from './source-assignees';
    const direct=(row:Row)=>({assignee:row.assignees[0]??null});
    const guarded=(row:Row)=>({assignee:row.assignees[0]?person(row.assignees[0]):null});
    function named(row:Row) {const assignee=row.assignees.at(0);return {assignee};}
    function unpacked(row:Row) {const [assignee]=row.assignees;return {assignee};}
    function shared(row:Row) {const {assignee,others}=shareAssignees(row.assignees);return {assignee,...others,label:row.labels[0]};}`;
  const [result]=await lint.lintText(code,{filePath:'apps/api/src/modules/peer-sync/providers/clickup-tasks.ts'});
  assert.deepEqual(result.messages.map(m=>[m.messageId,m.line]),[['first',2],['first',3],['first',4],['first',5]]);
  assert.equal((await lint.calculateConfigForFile('apps/api/src/modules/peer-sync/project-batch.ts')).rules[rule],undefined);
});
