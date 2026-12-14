import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {compound} from '../src/modules/security-detect/extract/compound.mjs';
import {Budget,Refused} from '../src/modules/security-detect/extract/limits.mjs';
import {ExtractedText} from '../src/modules/security-detect/extract/output.mjs';
import {documentRunner} from '../src/modules/security-detect/extract/runner.mjs';
import {zip} from './fixtures/zip';

const aws = 'AKIAQ7RT2MXL5PZ8WN3D';
const officeFiles = join(__dirname,'fixtures/office-files');

test('damaged Word 97 files are read or refused, never fail',async ()=>{
  const files = readdirSync(officeFiles).filter(name=>name.endsWith('.doc')).map(name=>readFileSync(join(officeFiles,name)));
  let seed = 12345;
  const random = (below:number) => { seed = (Math.imul(seed,1103515245)+12345)>>>0; return Math.floor(seed/4294967296*below); };
  for (let round=0;round<3000;round++) {
    const bytes = Buffer.from(files[random(files.length)]!);
    for (let left=1+random(6);left;left--) {
      const at = random(4) ? random(bytes.length) : 512+random(1024);
      const kind = random(4);
      if (kind===0) bytes[at] = random(256);
      else if (kind===1) bytes[at] = 255;
      else if (kind===2 && at+4<=bytes.length) bytes.writeUInt32LE(random(2) ? 0xffffffff : random(65536),at);
      else bytes.fill(random(256),at,Math.min(bytes.length,at+random(64)));
    }
    try {
      await compound({output:new ExtractedText(2_000_000),budget:new Budget({})},bytes,async ()=>undefined);
    } catch (error) {
      assert.ok(error instanceof Refused,'round '+round+': '+String(error));
    }
  }
});

test('small documents of hostile markup are read in time',async ()=>{
  const run = documentRunner({memoryMb:256,residentMb:360,timeoutMs:10_000}) as (file:Buffer)=>Promise<{ok:boolean;reason?:string;text?:string}>;
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const key = '<w:p><w:r><w:t>Key: '+aws+'</w:t></w:r></w:p>';
  const word = (body:string,styles?:string) => zip([...(styles===undefined ? [] : [{name:'word/styles.xml',data:'<w:styles '+ns+'>'+styles+'</w:styles>'}]),
    {name:'word/document.xml',data:'<w:document '+ns+'><w:body>'+key+body+'</w:body></w:document>'}]);
  const size = 1_500_000;
  const many = (count:number,item:(index:number)=>string) => Array.from({length:count},(_,index)=>item(index)).join('');
  const bodies:Record<string,string> = {
    openDistinct:many(150_000,index=>'<w:a'+index+'>')+many(150_000,index=>'</w:a'+index+'>'),
    unclosedQuotes:'<w:p a="'.repeat(size/8),
    quotesInTag:'<w:p '+'a="\''.repeat(size/4)+'>',
    attributeSpaces:'<w:p '+('a'+' '.repeat(2000)).repeat(700)+'>',
    attributeEqualsSpaces:'<w:p '+('a='+' '.repeat(2000)).repeat(700)+'>',
    angles:'< >'.repeat(size/3),
    opening:'<'.repeat(size)+'>',
    slashes:'</'.repeat(size/2)+'>',
    cdata:'<![CDATA['.repeat(size/9)+'>',
    comments:'<!--'.repeat(size/4)+'>',
    instructions:'<?'.repeat(size/2)+'>',
    doctypes:'<!DOCTYPE'.repeat(size/9)+'>',
    ampersands:'&'.repeat(size),
    longEntity:'&'+'a'.repeat(size),
    entities:('&'+'a'.repeat(31)).repeat(size/32),
    blanks:'<w:p><w:r><w:t xml:space="preserve">'+'\n \t'.repeat(size/3)+'</w:t></w:r></w:p>',
    nestedProperties:'<w:rPr>'.repeat(100_000)+'</w:rPr>'.repeat(100_000),
    longName:'<w:'+'a:'.repeat(size/2)+'>',
    ignorable:'<w:p Ignorable="'+many(100_000,index=>'p'+index+' ')+'">'+'<p5:x/>'.repeat(50_000),
    namespaces:'<w:p '+many(60_000,index=>'xmlns:p'+index+'="u" ')+'>'+'<p5:x/>'.repeat(50_000),
    repeatedSpaces:'<w:s c="1000"/>'.repeat(20_000),
    breaks:'<w:br/>'.repeat(200_000),
  };
  const documents:[string,Buffer][] = Object.entries(bodies).map(([name,body])=>[name,word(body)]);
  documents.push(['styleChain',word(many(20_000,index=>'<w:p><w:r><w:rPr><w:rStyle w:val="S'+index+'"/></w:rPr><w:t>x</w:t></w:r></w:p>'),
    many(20_000,index=>'<w:style w:styleId="S'+index+'"><w:basedOn w:val="S'+(index+1)+'"/></w:style>'))]);
  const odf = 'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"';
  documents.push(['changedRegions',zip([{name:'content.xml',data:'<office:document-content '+odf+'><office:body><text:tracked-changes>'+
    many(20_000,index=>'<text:changed-region text:id="c'+index+'"><text:deletion><text:p>del</text:p></text:deletion></text:changed-region>')+
    '</text:tracked-changes><text:p>Key: '+aws+'</text:p>'+many(20_000,index=>'<text:change text:change-id="c'+index+'"/>')+
    '</office:body></office:document-content>'}])]);
  const problems:string[] = [];
  for (const [name,file] of documents) {
    const {ok,reason,text} = await run(file);
    if (!ok || !text?.includes(aws)) problems.push(name+': '+JSON.stringify({ok,reason}));
  }
  assert.deepEqual(problems,[]);
});
