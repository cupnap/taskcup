import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {alertsOf,manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {added,bold,characterStyle,notSpecial,removed,special,vanish,word97,type Run} from './fixtures/word97';
import {zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const real = (name:string) => readFileSync(join(__dirname,'fixtures/office-files',name));
const aws = 'AKIAQ7RT2MXL5PZ8WN3D';
const whole = /(?:^|[^A-Za-z0-9_])AKIAQ7RT2MXL5PZ8WN3D(?![A-Za-z0-9_-])/;

async function extracted(name:string,file:Buffer) {
  const result = await extractDocument(file,new AbortController().signal);
  assert.ok('text' in result,name+': '+JSON.stringify(result));
  return result;
}

const key = (middle:Run[],props?:Buffer):Run[] =>
  [{text:'Ключ доступа: '+aws.slice(0,10),props},...middle,{text:aws.slice(10)+' конец',props},{text:'\r'}];

// Saved by LibreOffice as Word 97-2003; *.render.txt is what its reader sees.
test('M3 hidden text and recorded changes of real Word 97 files do not split a key',async t=>{
  for (const name of ['split-direct','split-charstyle','h1-hiddentext','h2-conditional','h4-charstyle','h5-direct',
    'track-ins1','track-replace1','track-del1','track-delall'])
    assert.match((await extracted(name,real(name+'.doc'))).text,whole,name);
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const name of ['split-charstyle.doc','track-replace1.doc']) {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:name}),201);
    const {id} = await uploadAttachment(f,issue.key,name,real(name));
    await waitForScan(f,id);
    await queue.drain();
    const {rows:[row]} = await f.db.pool.query('SELECT status,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
    assert.deepEqual(row,{status:'scanned',labels:['accessToken']},name);
    assert.equal((await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id).length,1,name);
  }
});

test('M3 Word 97 text is read as shown and as before its changes, whatever hides, inserts or splits it',async ()=>{
  const hiddenNote = [{kind:1},{kind:2,props:vanish()}] as const;
  const hiddenParagraph = [{kind:1},{kind:1,parent:0,props:vanish()},{kind:2,props:vanish()}] as const;
  const documents:[string,Buffer][] = [
    ['прямое скрытие',word97(key([{text:'XYZ',props:vanish()}]))],
    ['стиль знака',word97(key([{text:'XYZ',props:characterStyle(1)}]),{styles:hiddenNote})],
    ['стиль знака от скрытого стиля',word97(key([{text:'XYZ',props:characterStyle(2)}]),
      {styles:[{kind:1},{kind:2,props:vanish()},{kind:2,parent:1,props:bold}]})],
    ['скрытый стиль абзаца, ключ показан прямо',word97(key([{text:'XYZ'}],vanish(0)),{styles:hiddenParagraph,paragraphStyles:[1]})],
    ['Word переключает скрытие стиля абзаца стилем знака',word97(key([{text:'XYZ'}],characterStyle(2)),{styles:hiddenParagraph,paragraphStyles:[1]})],
    ['ключ показан обратным значением стиля',word97(key([{text:'XYZ'}],vanish(0x81)),{styles:hiddenParagraph,paragraphStyles:[1]})],
    ['скрытие в свойстве фрагмента',word97(key([{text:'XYZ',modifier:0x5c<<1|1<<8}]))],
    ['скрытие в группе свойств фрагмента',word97(key([{text:'XYZ',modifier:1<<1|1}]),{groups:[bold,vanish()]})],
    ['вставка внутри ключа',word97(key([{text:'Z',props:added}]))],
    ['удалено внутри ключа',word97(key([{text:'ZZ',props:removed}]))],
    ['ключ удалён целиком',word97([{text:'Отчёт '},{text:aws,props:removed},{text:' конец\r'}])],
    ['код поля внутри ключа',word97([{text:'Ключ доступа: '+aws.slice(0,10)},{text:'\x13',props:special},{text:' QUOTE "абв" '},
      {text:'\x14',props:special},{text:'XL5P'},{text:'\x15',props:special},{text:'Z8WN3D конец\r'}])],
    ['знаки поля в свойстве фрагмента',word97([{text:'Ключ доступа: '+aws.slice(0,10)},{text:'\x13',modifier:0x75<<1|1<<8},{text:' QUOTE "абв" '},
      {text:'\x14',modifier:0x75<<1|1<<8},{text:'XL5P'},{text:'\x15',modifier:0x75<<1|1<<8},{text:'Z8WN3D конец\r'}])],
    ['однобайтовый фрагмент внутри ключа',word97([{text:'Ключ доступа: '},{text:aws.slice(0,10),compressed:true},
      {text:'XYZ',compressed:true,props:vanish()},{text:aws.slice(10)+' конец\r'}])],
    ['скрытый знак абзаца',word97([{text:'Ключ доступа: '+aws.slice(0,10)},{text:'\r',props:vanish()},{text:aws.slice(10)+' конец\r'}])],
    ['удалённый знак абзаца',word97([{text:'Ключ доступа: '+aws.slice(0,10)},{text:'\r',props:removed},{text:aws.slice(10)+' конец\r'}])],
    ['мягкий перенос, рисунок и сноска внутри ключа',word97(key([{text:'\x1f\x08\x02'}]))],
    ['другая таблица',word97(key([{text:'XYZ',props:vanish()}]),{table:'0Table'})],
    ['без таблицы стилей',word97(key([{text:'XYZ',props:vanish()}]),{noStyles:true})],
    ['внутри архива',zip([{name:'протокол.doc',data:word97(key([{text:'XYZ',props:vanish()}]))}])],
  ];
  const missed = [];
  for (const [name,file] of documents) if (!whole.test((await extracted(name,file)).text)) missed.push(name);
  assert.deepEqual(missed,[]);
  const {text} = await extracted('обычный протокол',word97([{text:'Решили закупить '},{text:'черновик ',props:vanish()},{text:'40 паллет.\r'}]));
  assert.match(text,/Решили закупить 40 паллет\./);
  assert.match(text,/Решили закупить черновик 40 паллет\./);
});

test('M2 a character 0x13 that is not the mark of a field hides nothing after it',async ()=>{
  const split = key([{text:'XYZ',props:vanish()}]);
  const documents:[string,Buffer][] = [
    ['перед ключом',word97([{text:'A\x13B '},...split])],
    ['в абзаце перед ключом',word97([{text:'A\x13B\r'},...split])],
    ['внутри ключа',word97([{text:'Ключ доступа: '+aws.slice(0,10)+'\x13'+aws.slice(10)+' конец\r'}])],
    ['разделитель и конец поля без начала',word97([{text:'A\x14B\x15 '},...split])],
    ['свойство знака поля снято',word97([{text:'A'},{text:'\x13',props:notSpecial},{text:'B '},...split])],
    ['настоящее поле после',word97([{text:'A\x13B '},{text:'\x13',props:special},{text:' PAGE '},{text:'\x14',props:special},{text:'1'},
      {text:'\x15',props:special},{text:' '},...split])],
  ];
  // LibreOffice shows the key of these files whole; the colon before the key becomes 0x13.
  for (const name of ['split-direct','split-charstyle','h5-direct']) for (const mark of [0x13,0x07]) {
    const file = real(name+'.doc');
    const colon = file.indexOf(Buffer.from('доступа:','utf16le'))+Buffer.byteLength('доступа','utf16le');
    assert.equal(file[colon],0x3a,name);
    file[colon] = mark;
    documents.push([name+' '+mark,file]);
  }
  const missed = [];
  for (const [name,file] of documents) if (!whole.test((await extracted(name,file)).text)) missed.push(name);
  assert.deepEqual(missed,[]);
  // The code of a real field stays out of the text as it is shown.
  const {text} = await extracted('ссылка',real('hyperlink.doc'));
  assert.match(text.split('\n')[0]!,/^(?!.*HYPERLINK)/);
});
