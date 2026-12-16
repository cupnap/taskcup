import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkDocument,projectKeySchema} from '@taskcup/shared';
import {mondayHtmlText} from '../src/modules/peer-sync/providers/monday-html';
import {mondayBoardKey,mondayItemKey} from '../src/modules/peer-sync/providers/monday-keys';

test('monday.com boards get valid Taskcup keys and items keep their full number in the source key',()=>{
  assert.equal(mondayBoardKey('Launch plan','4810000001'),'LP0001');
  assert.equal(mondayBoardKey('Roadmap','99'),'ROADM99');
  assert.equal(mondayBoardKey('Маркетинг','4810002345'),'MON2345');
  for (const key of ['LP0001','ROADM99','MON2345']) assert.ok(projectKeySchema.safeParse(key).success,key);
  const items=['123','9120000001','9120000002','5000000000','18446744073709551615'];
  const keys=items.map(id=>mondayItemKey('LP0001',id));
  assert.deepEqual(keys,['LP0001-123','LP0001-9120000001','LP0001-9120000002','LP0001-5000000000','LP0001-18446744073709551615']);
  assert.equal(new Set(keys).size,keys.length);
});

test('monday.com update HTML becomes a checked rich document',()=>{
  const rich=mondayHtmlText('<p>Logo pack is <strong>ready</strong> for <a href="https://example.test/kit">the kit</a></p><ul><li>SVG</li><li>PNG</li></ul>');
  assert.deepEqual(rich.warnings,[]);
  assert.ok(rich.document && checkDocument(rich.document).ok);
  assert.match(rich.text,/Logo pack is ready for the kit/u);
  assert.match(rich.text,/SVG[\s\S]*PNG/u);
  assert.match(JSON.stringify(rich.document),/https:\/\/example\.test\/kit/u);
  const unsafe=mondayHtmlText('<p><a href="javascript:alert(1)">open</a> <a data-mention-type="User" href="https://company.monday.com/users/51001">@Dana</a> <script>x</script>*not bold*</p>');
  assert.doesNotMatch(JSON.stringify(unsafe.document),/javascript:|users\/51001/u);
  assert.match(unsafe.text,/open @Dana/u);
  assert.match(unsafe.text,/\*not bold\*/u);
  assert.deepEqual(mondayHtmlText('',' plain fallback ').text,' plain fallback ');
  assert.deepEqual(mondayHtmlText(null).text,'');
  const deep=mondayHtmlText('<div>'.repeat(200)+'deep'+'</div>'.repeat(200));
  assert.deepEqual(deep.warnings,['document-limit']);
  assert.equal(deep.text,'deep');
});
