import assert from 'node:assert/strict';
import test from 'node:test';
import {ESLint} from 'eslint';

const rule='sources/enums';
const lint=new ESLint({ruleFilter:({ruleId})=>ruleId===rule});

test('source providers parse documented value sets without rejecting unknown values',async()=>{
  const code=`import {z} from 'zod';
    import {sourceEnum} from './source-http';
    enum State {Open='open'}
    const strict=z.object({state:z.enum(['open','closed']),kind:z.nativeEnum(State)});
    const lenient=z.object({state:sourceEnum(['open','closed'],'open'),kind:z.literal('commentCard')});`;
  const [result]=await lint.lintText(code,{filePath:'apps/api/src/modules/peer-sync/providers/github-shapes.ts'});
  assert.deepEqual(result.messages.map(m=>[m.messageId,m.line]),[['strict',4],['strict',4]]);
  assert.equal((await lint.calculateConfigForFile('apps/api/src/modules/peer-sync/providers/linear-issues.ts')).rules[rule][0],2);
  assert.equal((await lint.calculateConfigForFile('apps/api/src/modules/peer-sync/sync-controller.ts')).rules[rule],undefined,
    'request bodies of Taskcup routes keep strict enums');
});
