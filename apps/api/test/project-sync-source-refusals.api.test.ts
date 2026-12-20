import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {passFixture,PassSource} from './fixtures/project-sync-pass';

// https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#resource-limitations and the 402 of
// https://developers.asana.com/docs/errors refuse a part of an answer, which tells nothing of the project. Only its list does.
test('a source that refuses a part of the project is unavailable for a while, one that does not list the project has none',async t=>{
  const source=new PassSource();
  const f=await passFixture(t,source);
  const preview=async()=>{
    const reply=await f.request(f.admin,f.path+'/preview','POST',f.selection);
    return [reply.status,(await reply.json() as {error?:{code:string}}).error?.code];
  };
  for (const detail of ['resource-limit',undefined]) {
    source.before=async operation=>{if (operation==='issues') throw new SourceFailure('unavailable',undefined,detail);};
    assert.deepEqual(await preview(),[503,'PROJECT_SOURCE_UNAVAILABLE'],String(detail));
  }
  source.before=async operation=>{if (operation==='projects') throw new SourceFailure('unavailable');};
  assert.deepEqual(await preview(),[409,'PROJECT_SOURCE_NOT_FOUND']);
});
