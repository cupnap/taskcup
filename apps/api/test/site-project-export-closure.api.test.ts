import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteProjectStreamEndSchema, siteProjectStreamErrorSchema, siteProjectStreamRecordSchema } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { archiveLines, transferPath } from './site-project-transfer-fixture';

test('bounds late references while the writer keeps extending the archive graph', {timeout:120_000}, async t=>{
  const f = await issueFixture(t);
  const create = async (title:string) =>
    response<{key:string}>(await f.request(f.admin,f.list,'POST',{title}),201);
  let endpoint = await create('Опись основной отгрузки');
  let grown = 0;
  const writerSafetyLimit = 64;
  const {pool} = f.db;
  const query = pool.query.bind(pool);
  // Extend the graph before the initial page and before every late lookup.
  const writer = t.mock.method(pool,'query',async (...args:unknown[])=>{
    if (typeof args[0]==='string' && args[0].includes(' AS exportable') && Array.isArray(args[1])
        && (grown===0 || Array.isArray(args[1].at(-1))) && grown<writerSafetyLimit) {
      const peer = await create('Уточнение акта '+(grown+1));
      await response(await f.request(f.admin,'/issues/'+endpoint.key+'/links','POST',{
        targetKey:peer.key,type:'blocks',
      }),201);
      endpoint = peer;
      grown++;
    }
    return Reflect.apply(query,pool,args);
  });

  const emitted = new Set<number>();
  const targets = new Set<number>();
  let terminal:unknown;
  try {
    const result = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project&stream=true');
    assert.equal(result.status,200);
    for await (const value of archiveLines(result.body!)) {
      assert.equal(terminal,undefined,'The terminal must be the final record');
      const record = siteProjectStreamRecordSchema.safeParse(value);
      if (record.success && record.data.kind==='issue') {
        const number = Number(record.data.data.number);
        assert.ok(!emitted.has(number));
        emitted.add(number);
      }
      if (record.success && record.data.kind==='link') targets.add(Number(record.data.data.target));
      if (siteProjectStreamEndSchema.safeParse(value).success || siteProjectStreamErrorSchema.safeParse(value).success) terminal = value;
    }
  } finally { writer.mock.restore(); }
  t.diagnostic(JSON.stringify({grown,emitted:emitted.size,terminal}));
  assert.ok(grown>1 && grown<writerSafetyLimit,'Export must stop while the writer can still extend the graph');
  assert.equal(emitted.size,grown);
  assert.equal([...targets].filter(number=>!emitted.has(number)).length,1);
  assert.equal(siteProjectStreamErrorSchema.parse(terminal).error.code,'SITE_PROJECT_EXPORT_CHANGED');
});
