import assert from 'node:assert/strict';
import {test} from 'node:test';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {documentRunner} from '../src/modules/security-detect/extract/runner.mjs';
import {compoundFile,endlessMiniStream,sharedStreams} from './fixtures/compound';
import {added,longPropertyPage,removed,vanish,word97,word97Pieces,word97Streams,type Run} from './fixtures/word97';
import {zip} from './fixtures/zip';

type Result = {ok:boolean;reason?:string;text?:string};
const aws = 'AKIAQ7RT2MXL5PZ8WN3D';
const wordNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relation = (type:string,target:string) => declaration+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
  '<Relationship Id="rId1" Type="'+relationships+type+'" Target="'+target+'"/></Relationships>';
const word = (body:string,styles='',close='</w:body></w:document>',extra:{name:string;data:string}[]=[]) => zip([
  {name:'_rels/.rels',data:relation('/officeDocument','word/document.xml')},
  {name:'word/_rels/document.xml.rels',data:relation('/styles','styles.xml')},
  {name:'word/document.xml',data:declaration+'<w:document '+wordNs+'><w:body>'+body+close},...extra,
  {name:'word/styles.xml',data:declaration+'<w:styles '+wordNs+'>'+styles+'</w:styles>'},
]);
const extract = (file:Buffer) => extractDocument(file,new AbortController().signal);
const keyRun = '<w:p><w:r><w:t>Ключ: '+aws+'</w:t></w:r></w:p>';

test('L1 a large document whose styles come after the text is read within the budget of one pass',async ()=>{
  const styles = '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"/><w:style w:type="character" w:styleId="C0"><w:rPr><w:vanish/></w:rPr></w:style>'+
    '<w:style w:type="character" w:styleId="C1"/><w:style w:type="character" w:styleId="C2"/>';
  // Revision ids differ from run to run, as Word writes them: the part does not compress like a bomb.
  let seed = 7;
  const run = (style:number) => '<w:r w:rsidR="'+(seed = (seed*1103515245+12345)%2147483648).toString(16)+'"><w:rPr><w:rStyle w:val="C'+style+'"/><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>'+
    '<w:color w:val="1F3864"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="ru-RU" w:eastAsia="en-US" w:bidi="fa-IR"/></w:rPr><w:t>д</w:t></w:r>';
  const paragraph = () => '<w:p><w:pPr><w:pStyle w:val="Normal"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>'+
    Array.from({length:30},(_,index)=>run(index%3)).join('')+'</w:p>';
  const hidden = '<w:p><w:r><w:t>Ключ: '+aws.slice(0,10)+'</w:t></w:r><w:r><w:rPr><w:rStyle w:val="C0"/></w:rPr><w:t>XYZ</w:t></w:r>'+
    '<w:r><w:t>'+aws.slice(10)+'</w:t></w:r></w:p>';
  const size = Buffer.byteLength(paragraph());
  const filler = () => Array.from({length:Math.floor(26_000_000/size)},paragraph).join('');
  // Two passes over 52 MB of text parts would exceed the 100 MB a document may unpack to.
  const notes = declaration+'<w:footnotes '+wordNs+'>'+filler()+'</w:footnotes>';
  assert.ok(Buffer.byteLength(notes)>25_500_000);
  const result = await extract(word(hidden+filler(),styles,undefined,[{name:'word/footnotes.xml',data:notes}]));
  assert.ok('text' in result,JSON.stringify(result));
  assert.match(result.text,new RegExp(aws));
});

test('L2 streams of a compound file that share sectors cannot multiply what the parser reads',async ()=>{
  // No resident limit: the parser itself has to refuse, not the watchdog that kills it.
  const run = documentRunner({memoryMb:256,residentMb:4096,timeoutMs:60_000}) as (file:Buffer)=>Promise<Result>;
  const text = Buffer.from('Package text run of an embedded file. '.repeat(27_600)).subarray(0,1024*1024);
  assert.deepEqual(await run(sharedStreams('Package',1000,text)),{ok:false,reason:'limitsExceeded'});
  assert.deepEqual(await run(sharedStreams('CONTENTS',50,text)),{ok:false,reason:'limitsExceeded'});
  assert.deepEqual(await run(sharedStreams('Workbook',20_000,text)),{ok:false,reason:'limitsExceeded'});
  const [document,table] = word97Streams([{text:'Журнал выкладки склада. '.repeat(20_000)+'\r'}]);
  assert.deepEqual(await run(sharedStreams('WordDocument',200,document!.data,[table!])),{ok:false,reason:'limitsExceeded'});
  assert.deepEqual((await run(sharedStreams('WordDocument',1,document!.data,[table!]))).ok,true);
  const single = await run(sharedStreams('Package',1,text));
  assert.equal(single.ok,true);
});

test('L3 small documents with long blanks, unmatched or unclosed tags are read in time',async ()=>{
  const blanks = '<w:p><w:r><w:t xml:space="preserve">'+' '.repeat(1_000_000)+'x</w:t></w:r></w:p>';
  const documents:[string,Buffer][] = [
    ['пробелы',word(blanks+keyRun)],
    ['незакрытые и чужие закрывающие теги',word('<w:p>'+'<w:x>'.repeat(100_000)+'</w:y>'.repeat(100_000)+'</w:p>'+keyRun)],
    ['начала тегов без конца',word(keyRun+'<w:p>текст',undefined,'<a '.repeat(400_000))],
    ['объявления без конца',word(keyRun+'<w:p>текст',undefined,'<!DOCTYPE '.repeat(100_000))],
    ['длинное имя атрибута',word('<w:p '+'a'.repeat(400_000)+'/ b="1"></w:p>'+keyRun)],
    ['стек тегов в стилях',word(keyRun,'<w:x>'.repeat(100_000)+'</w:y>'.repeat(100_000))],
  ];
  for (const [name,file] of documents) {
    const result = await extract(file);
    assert.ok('text' in result,name+': '+JSON.stringify(result));
    assert.match(result.text,new RegExp(aws),name);
    assert.equal(result.truncated,false,name);
  }
});

test('L3 text left out at the limit is reported even when the views that were read are short',async ()=>{
  const result = await extract(word('<w:p><w:r><w:t xml:space="preserve">'+' '.repeat(2_100_000)+'</w:t><w:br/></w:r></w:p>'+keyRun));
  assert.ok('text' in result,JSON.stringify(result));
  assert.equal(result.truncated,true);
});

const report = 'Weekly warehouse release report for the storage team, deploy notes and open questions. ';
const minutes = 'Отчёт о выкладке склада за неделю, вопросы и решения по поставке. ';
const filled = (line:string,length:number) => line.repeat(Math.ceil(length/line.length)).slice(0,length);
const paragraphs = (line:string,length:number) => (filled(line,1000)+'\r').repeat(Math.ceil(length/1001));
const changes:Run[] = [{text:'вставка',props:added},{text:'удалено',props:removed}];
const whole = new RegExp('(?:^|[^A-Za-z0-9_])'+aws+'(?![A-Za-z0-9_-])');
const complete = async (name:string,file:Buffer) => {
  const result = await extract(file);
  if (!('text' in result)) return [name+': '+JSON.stringify(result)];
  return [...(whole.test(result.text) ? [] : [name+': the key is not found']),...(result.truncated ? [name+': truncated'] : [])];
};

test('M1 the text of a Word 97 document counts once: what is embedded in a large one is read to the end',async ()=>{
  const embedded = zip([{name:'deploy/prod.env',data:'AWS_KEY='+aws+'\n'}]);
  const problems:string[] = [];
  for (const thousands of [400,600,1200,1800]) for (const tracked of [false,true]) {
    const name = thousands+(tracked ? ' с правками' : '');
    const streams = word97Streams([{text:filled(report,thousands*1000),compressed:true},...(tracked ? changes : []),{text:'\r',compressed:true}]);
    problems.push(...await complete('Package '+name,compoundFile([...streams,{name:'Package',data:embedded}])));
    problems.push(...await complete('свойства '+name,compoundFile([...streams,{name:'\x05SummaryInformation',data:Buffer.from('Key: '+aws+' end')}])));
  }
  // The Cyrillic text of the document is not in the printable runs; the embedded text stays within the limit as before.
  const log = zip([{name:'deploy/log.txt',data:filled(report,1_500_000)+'\nAWS_KEY='+aws+'\n'}]);
  problems.push(...await complete('кириллица и большой журнал',
    compoundFile([...word97Streams([{text:filled(minutes,1_500_000)+'\r'}]),{name:'Package',data:log}])));
  assert.deepEqual(problems,[]);
});

test('M1 a Word 97 document within the limit is read whole, whatever its encoding and recorded changes',async ()=>{
  const end = {text:'\rKey: '+aws+' end\r'};
  const problems:string[] = [];
  for (const thousands of [500,900,1100,1500,1900]) {
    problems.push(...await complete('латиница, один байт '+thousands,word97([{text:filled(report,thousands*1000),compressed:true},{...end,compressed:true}])));
    problems.push(...await complete('латиница, два байта '+thousands,word97([{text:filled(report,thousands*1000)},end])));
    problems.push(...await complete('кириллица '+thousands,word97([{text:filled(minutes,thousands*1000)},end])));
  }
  for (const thousands of [300,450,550,700,1200,1800]) for (const line of [report,minutes])
    problems.push(...await complete('правки '+thousands+' '+line.slice(0,5),word97([{text:filled(line,thousands*1000)},...changes,end])));
  // Changes and hidden text all over a document of 1.8 million characters.
  const dense = Array.from({length:600},()=>[{text:filled(report,3000),compressed:true},...changes,{text:'скрыто',props:vanish()}]).flat();
  problems.push(...await complete('правки в каждом абзаце',word97([...dense,end])));
  assert.deepEqual(problems,[]);
});

test('M1 a secret split by a change in a large document is found at the change, its text before and after is not repeated',async ()=>{
  const key = [{text:'\rKey: '+aws.slice(0,10)},{text:'ZZ',props:removed},{text:aws.slice(10)+' end\r'}];
  const runs = (size:number):Run[] => [{text:paragraphs(report,size),compressed:true},...key,{text:paragraphs(report,size),compressed:true}];
  for (const size of [200_000,850_000]) {
    const result = await extract(word97(runs(size)));
    assert.ok('text' in result,JSON.stringify(result));
    assert.match(result.text,whole);
    assert.match(result.text,new RegExp(aws.slice(0,10)+'ZZ'+aws.slice(10)));
    assert.equal(result.truncated,false);
    assert.ok(result.text.length<size*4.2,'text '+result.text.length+' of '+size*2);
  }
});

test('M1 text past the limit of Word 97 documents is still reported',async ()=>{
  const long = word97([{text:paragraphs(minutes,3_000_000)}]);
  const result = await extract(zip([{name:'сводка.doc',data:long},{name:'архив.doc',data:long}]));
  assert.ok('text' in result,JSON.stringify(result));
  assert.equal(result.truncated,true);
});

// The parser stops after a number of steps in proportion to the file; the key outside the Word text is still read.
test('L1 control characters, property pages and endless mini streams of a small file stay within the work budget',async ()=>{
  const run = documentRunner({memoryMb:256,residentMb:360,timeoutMs:5000}) as (file:Buffer)=>Promise<Result & {truncated?:boolean}>;
  const others = [{name:'\x05SummaryInformation',data:Buffer.from('Key: '+aws+' end. '.repeat(400))}];
  const overlapping = (byte:number,count:number) => word97Pieces(Buffer.alloc(300_000,byte),
    Array.from({length:count},()=>({start:0,length:300_000})),{others});
  const alternating = (byte:number) => word97Pieces(Buffer.alloc(512,byte),
    Array.from({length:480_000},(_,index)=>({start:index%2*256+index%200,length:1})),{pages:[longPropertyPage(0),longPropertyPage(256)],others});
  const group = Buffer.concat(Array.from({length:10_000},()=>Buffer.from([0x35,0x08,1])));
  const documents:[string,Buffer,boolean][] = [
    ['концы абзацев',overlapping(0x0d,2000),true],
    ['концы абзацев, больше фрагментов',overlapping(0x0d,20_000),true],
    ['знаки без вида',overlapping(0x01,20_000),true],
    ['начала полей',overlapping(0x13,500),true],
    ['обычный текст',overlapping(0x61,20_000),true],
    ['чередование страниц свойств',alternating(0x61),true],
    ['чередование страниц свойств у знаков без вида',alternating(0x01),true],
    ['свойства фрагментов',word97Pieces(Buffer.alloc(4096,0x61),Array.from({length:100_000},(_,index)=>({start:index%4096,length:1,modifier:1})),
      {groups:[group],others}),true],
    ['петля мини-потока',endlessMiniStream(20_000,others.map(stream=>({...stream,data:Buffer.concat([stream.data,Buffer.alloc(5000,0x20)])}))),false],
  ];
  const problems:string[] = [];
  for (const [name,file,cut] of documents) {
    const {ok,reason,text,truncated} = await run(file);
    if (!ok || !whole.test(text ?? '') || cut && !truncated) problems.push(name+' '+file.length+': '+JSON.stringify({ok,reason,truncated,key:whole.test(text ?? '')}));
  }
  assert.deepEqual(problems,[]);
});

test('L1 honest documents of control characters, short runs and many pieces are read within the work budget',async ()=>{
  const cells = Array.from({length:40_000},(_,index)=>({text:(index%97)+'\x07'+(index%89)+'\x07\x07',compressed:true}));
  const runs = Array.from({length:20_000},(_,index)=>({text:'слово '+(index%97)+' ',props:index%3 ? Buffer.concat([vanish(0),added]) : undefined}));
  const end = {text:'\rKey: '+aws+' end\r'};
  const problems:string[] = [];
  problems.push(...await complete('ячейки таблицы',word97([...cells,end])));
  problems.push(...await complete('короткие фрагменты',word97([...runs,end])));
  problems.push(...await complete('пустые абзацы',word97([{text:'\r'.repeat(300_000),compressed:true},end])));
  problems.push(...await complete('однознаковые фрагменты',word97Pieces(Buffer.from(filled(report,4000)+' Key: '+aws+' end '),
    Array.from({length:4000},(_,index)=>({start:index,length:1})))));
  assert.deepEqual(problems,[]);
});
