import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {runIsolated} from '../src/modules/security-detect/extract/isolate.mjs';
import {decodeXml,xmlText} from '../src/modules/security-detect/extract/xml-text.mjs';

type Result = {ok:boolean;reason?:string;text?:string};
const run = runIsolated as (options:{args:string[];input:Buffer;timeoutMs:number;rssLimitBytes:number}) => Promise<Result>;

function script(source:string) {
  const directory = mkdtempSync(join(tmpdir(),'extract-'));
  const file = join(directory,'child.mjs');
  writeFileSync(file,source);
  return ['--max-old-space-size=64','--permission','--allow-fs-read='+directory,file];
}

test('2 a parser that grows array buffers past its resident limit is stopped alone, without a reply from it',async ()=>{
  // Array buffers live outside the V8 heap: --max-old-space-size=64 does not stop this child.
  const args = script(`const kept = []; for (;;) { const b = Buffer.alloc(32*1024*1024, 1); kept.push(b); }`);
  const begin = performance.now();
  assert.deepEqual(await run({args,input:Buffer.alloc(0),timeoutMs:20_000,rssLimitBytes:256*1024*1024}),{ok:false,reason:'limitsExceeded'});
  assert.ok(performance.now()-begin<5000);
  const fine = script(`process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({ok:true,text:'готово'})));`);
  assert.deepEqual(await run({args:fine,input:Buffer.from('x'),timeoutMs:5000,rssLimitBytes:256*1024*1024}),{ok:true,text:'готово'});
  const slow = script(`setInterval(()=>{},1000);`);
  assert.deepEqual(await run({args:slow,input:Buffer.alloc(0),timeoutMs:300,rssLimitBytes:256*1024*1024}),{ok:false,reason:'timeout'});
});

test('3 XML text keeps runs of one paragraph together and separates paragraphs, cells and properties',()=>{
  const text = (xml:string) => xmlText(decodeXml(Buffer.from(xml,'utf8'))) as string;
  assert.equal(text('<w:p><w:r><w:t>ghp_ab</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>cd</w:t></w:r></w:p>'),'ghp_abcd');
  assert.equal(text('<w:p>\n  <w:r><w:t>ab</w:t></w:r>\n  <w:r><w:t xml:space="preserve"> cd</w:t></w:r>\n</w:p>'),'ab cd');
  assert.equal(text('<row><c><v>4000</v></c><c><v>1234</v></c></row><row><c><v>5678</v></c></row>').trim(),'4000\n1234\n5678');
  assert.equal(text('<Properties><Pages>12</Pages><Words>3184</Words></Properties>').trim(),'12\n3184');
  assert.equal(text('<w:t><![CDATA[a < b]]></w:t>'),'a < b');
  assert.equal(text('<text:p>один<text:s text:c="2"/>два<text:tab/>три</text:p>'),'один  два\tтри');
  assert.equal(xmlText(decodeXml(Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('<w:t>Ключ</w:t>','utf16le')]))),'Ключ');
  assert.equal(xmlText(decodeXml(Buffer.from('<?xml version="1.0" encoding="windows-1251"?><t>\xcf\xf0\xe8\xe2\xe5\xf2</t>','latin1'))).trim(),'Привет');
});
