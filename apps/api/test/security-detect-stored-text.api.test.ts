import assert from 'node:assert/strict';
import {test} from 'node:test';
import {storedText} from '../src/modules/security-detect/stored-text';
import {issueFixture} from './issues-fixture';

test('1 every string a parser can produce is storable after normalization, losing nothing but NUL and broken surrogates',async t=>{
  const f = await issueFixture(t);
  const alphabet = ['\0','\uD800','\uDFFF','\uD83D\uDE00','a','Ж','\n','\t',' ','\u200B','\uFFFE','\u0001','"','\\','\u2028','€'];
  let seed = 20261201;
  const random = () => (seed = (seed*1103515245+12345)%2147483648)/2147483648;
  const client = await f.db.pool.connect();
  try {
    await client.query('CREATE TEMP TABLE stored_probe(value text,doc jsonb)');
    for (let sample=0;sample<500;sample++) {
      const raw = Array.from({length:1+Math.floor(random()*40)},()=>alphabet[Math.floor(random()*alphabet.length)]).join('');
      const value = storedText(raw);
      const {rows:[row]} = await client.query<{value:string;doc:{text:string}}>(
        'INSERT INTO stored_probe VALUES($1,$2) RETURNING value,doc',[value,JSON.stringify({text:value})]);
      // Halves of a pair separated by a NUL are not joined into a character that was never there.
      const expected = raw.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,'\uFFFD').replaceAll('\0','');
      assert.equal(row?.value,expected,JSON.stringify(raw));
      assert.equal(row?.doc.text,expected,JSON.stringify(raw));
    }
  } finally {
    client.release();
  }
});
