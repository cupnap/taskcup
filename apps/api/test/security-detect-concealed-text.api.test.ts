import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {DetectionAlert,Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {cell,docx,paragraph,pdfObjects,pdfStream,pptx,run,xlsx} from './fixtures/office';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan,type Fixture} from './fixtures/security-detect';
import {zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_'+'Q'.repeat(36);
const [head,rest] = [token.slice(0,22),token.slice(22)];
const signal = () => new AbortController().signal;
const sample = (name:string) => readFileSync(join(__dirname,'fixtures/encrypted',name));
const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const wordNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="'+officeRel+'"';
const tracked = (kind:'del'|'ins',text:string) => '<w:'+kind+' w:id="7" w:author="Редактор Документа" w:date="2026-11-30T10:00:00Z"><w:r>'+
  (kind==='del' ? '<w:delText xml:space="preserve">'+text+'</w:delText>' : '<w:t xml:space="preserve">'+text+'</w:t>')+'</w:r></w:'+kind+'>';
const odtHidden = (body:string) => zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
  {name:'content.xml',data:'<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '+
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0">'+
    '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>'+
    '<style:style style:name="H" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles>'+
    '<office:body><office:text>'+body+'</office:text></office:body></office:document-content>'}]);

// A legacy compound file whose streams only carry the names; the review hid nothing else in it.
function compoundFile(payload:Buffer) {
  const header = Buffer.alloc(512);
  Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]).copy(header);
  header.writeUInt16LE(0x003e,24); header.writeUInt16LE(0x0003,26); header.writeUInt16LE(0xfffe,28); header.writeUInt16LE(9,30);
  return Buffer.concat([header,payload]);
}

function pdfWithTrailer(objects:string[],trailer:string) {
  let body = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n','latin1');
  const offsets:number[] = [];
  objects.forEach((object,index)=>{
    offsets.push(body.length);
    body = Buffer.concat([body,Buffer.from((index+1)+' 0 obj\n'+object+'\nendobj\n','latin1')]);
  });
  const xref = body.length;
  return Buffer.concat([body,Buffer.from('xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+
    offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R '+trailer+
    ' >>\nstartxref\n'+xref+'\n%%EOF\n','latin1')]);
}

const encrypted:[string,Buffer][] = [
  ['Word, защищённый паролем в Office.docx',sample('protected.docx')],
  ['Excel, защищённый паролем в Office.xlsx',sample('protected.xlsx')],
  ['PDF с паролем на открытие (AES-256).pdf',sample('protected.pdf')],
  ['пакет EncryptedPackage в составном файле.docx',compoundFile(Buffer.concat([Buffer.from('EncryptionInfo','utf16le'),Buffer.alloc(16),
    Buffer.from('EncryptedPackage','utf16le'),Buffer.alloc(16),randomBytes(8192)]))],
  ['PDF со стандартным шифрованием и паролем пользователя.pdf',pdfWithTrailer(['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
    '<< /Length 10 >>\nstream\nBT ET     \nendstream','<< /Filter /Standard /V 1 /R 2 /O <'+'11'.repeat(32)+'> /U <'+'22'.repeat(32)+'> /P -4 >>'],
  '/Encrypt 5 0 R /ID [<'+'33'.repeat(16)+'> <'+'33'.repeat(16)+'>]')],
  ['защищённый Word внутри архива.zip',zip([{name:'readme.txt',data:'Выкладка склада\n'},{name:'договор.docx',data:sample('protected.docx')}])],
  ['защищённый PDF внутри пакета Word.docx',docx(paragraph(run('Сверка поставщика')),[{name:'word/embeddings/акт.pdf',data:sample('protected.pdf')}])],
];

// Each document shows the token on screen while a hidden or deleted piece sits inside it.
const concealed:[string,Buffer][] = [
  ['скрытый run (vanish) внутри токена.docx',docx(paragraph(run(head)+run(' ','<w:vanish/>')+run(rest)))],
  ['удалённая правка (w:del) внутри токена.docx',docx(paragraph(run(head)+tracked('del',' — ')+run(rest)))],
  ['перемещённый фрагмент (w:moveFrom) внутри токена.docx',docx(paragraph(run(head)+
    '<w:moveFrom w:id="8" w:author="Редактор Документа" w:date="2026-11-30T10:00:00Z"><w:r><w:t>фрагмент</w:t></w:r></w:moveFrom>'+run(rest)))],
  ['скрытый span ODT (display:none) внутри токена.odt',odtHidden('<text:p>'+head+'<text:span text:style-name="H"> </text:span>'+rest+'</text:p>')],
  ['рецензирование: удалена лишняя буква внутри ключа AWS.docx',docx(paragraph(run('Ключ доступа AKIAQ7XK2MPL')+tracked('del','x')+run('9RVTW4ZN')))],
  ['рецензирование: вставлена буква внутри ключа AWS.docx',docx(paragraph(run('Ключ доступа AKIAQ7XK2MPL')+tracked('ins','x')+run('9RVTW4ZN')))],
  ['токен целиком в скрытом тексте.docx',docx(paragraph(run('Сверка поставщика ')+run(token,'<w:vanish/>')))],
  ['токен целиком в удалённой правке.docx',docx(paragraph(run('Сверка поставщика ')+tracked('del',token)))],
];
const awsKey = 'AKIAQ7XK2MPL9RVTW4ZN';

// Office keeps link targets, alternative text and document variables in attributes, not in element text.
const attributes:[string,Buffer][] = [
  ['токен в адресе гиперссылки.docx',docx('<w:p><w:hyperlink r:id="rId9"><w:r><w:t>вебхук выкладки</w:t></w:r></w:hyperlink></w:p>',[
    {name:'word/_rels/document.xml.rels',data:'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId9" Type="'+officeRel+'/hyperlink" Target="https://hooks.example.test/deploy?access='+token+'" TargetMode="External"/></Relationships>'}])],
  ['токен в замещающем тексте картинки.docx',docx('<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'+
    '<wp:docPr id="1" name="Рисунок 1" descr="'+token+'"/></wp:inline></w:drawing></w:r></w:p>')],
  ['токен в переменной документа.docx',docx(paragraph(run('Сверка')),[{name:'word/settings.xml',data:'<?xml version="1.0"?><w:settings '+wordNs+
    '><w:docVars><w:docVar w:name="deployKey" w:val="'+token+'"/></w:docVars></w:settings>'}])],
  ['токен в поле HYPERLINK Word.docx',docx('<w:p><w:fldSimple w:instr=" HYPERLINK &quot;https://hooks.example.test/?key='+token+'&quot; "><w:r><w:t>ссылка</w:t></w:r></w:fldSimple></w:p>')],
  ['токен в подсказке ссылки слайда.pptx',pptx(['План закупок'],[{name:'ppt/slides/slide2.xml',data:'<?xml version="1.0"?><p:sld '+
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>'+
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Схема" descr="Схема склада" title="ключ '+token+'"/></p:nvSpPr><p:txBody><a:p><a:r>'+
    '<a:rPr><a:hlinkClick r:id="" tooltip="Открыть"/></a:rPr><a:t>Схема</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'}])],
  ['токен в подсказке гиперссылки листа.xlsx',xlsx(['Склад'],'<row r="1">'+cell('A1',0,true)+'</row>',[{name:'xl/worksheets/sheet3.xml',data:
    '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/><hyperlinks>'+
    '<hyperlink ref="A1" display="Склад" tooltip="'+token+'"/></hyperlinks></worksheet>'}])],
];

async function scanned(f:Fixture,queue:Awaited<ReturnType<typeof manualScanQueue>>,name:string,file:Buffer) {
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:name.slice(0,80)}),201);
  const {id} = await uploadAttachment(f,issue.key,name,file);
  await waitForScan(f,id);
  await queue.drain();
  const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
    'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
  const alerts = (await alertsOf(f,'dlp')).filter((alert:DetectionAlert)=>alert.issueId===issue.id);
  return {row,alerts};
}

test('H1 password-protected Office and PDF documents are reported as encrypted, never as clean',async ()=>{
  for (const [name,file] of encrypted) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result,name+': '+JSON.stringify(result));
    assert.equal(result.gap,'encrypted',name);
  }
});

test('H1 an encrypted upload is marked as not checked and alerts even when partial-scan alerts are off',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  for (const [name,file] of encrypted) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,reason:row?.reason},{status:'unscanned',reason:'encrypted'},name);
    assert.equal(alerts.length,1,name);
    assert.equal(alerts[0]!.evidence.unscanned,'encrypted',name);
  }
});

test('H2 hidden, deleted and moved-away text inside a token does not break it; hidden tokens are read too',async ()=>{
  for (const [name,file] of concealed) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result,name);
    const expected = name.includes('AWS') ? new RegExp('(?:^|[^A-Z0-9])'+awsKey+'(?![A-Z0-9])') : new RegExp(token);
    assert.match(result.text,expected,name);
  }
});

test('H2 the scan finds the token behind hidden text and tracked changes and alerts',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const [name,file] of concealed) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,labels:row?.labels},{status:'scanned',labels:['accessToken']},name);
    assert.equal(alerts.length,1,name);
    assert.deepEqual(alerts[0]!.evidence.classifications,['accessToken'],name);
  }
});

test('M2 link targets, alternative text, document variables and field codes are checked',async t=>{
  for (const [name,file] of attributes) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result && result.text.includes(token),name);
  }
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const [name,file] of attributes.slice(0,3)) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,labels:row?.labels},{status:'scanned',labels:['accessToken']},name);
    assert.equal(alerts.length,1,name);
  }
});

test('H2 M2 ordinary documents with tracked changes, hidden notes, links and pictures stay without findings',async t=>{
  const ordinary:[string,Buffer][] = [
    ['договор с правками.docx',docx(paragraph(run('Поставщик обязуется ')+tracked('del','в течение 10 дней ')+tracked('ins','в течение 5 рабочих дней ')+
      run('поставить товар.'))+paragraph(run('Примечание для юриста','<w:vanish/>')))],
    ['протокол со скрытым абзацем.odt',odtHidden('<text:p>Решили закупить <text:span text:style-name="H">черновик</text:span> 40 паллет.</text:p>')],
    ['ссылки и картинки.docx',docx('<w:p><w:hyperlink r:id="rId9"><w:r><w:t>портал поставщика</w:t></w:r></w:hyperlink></w:p>'+
      '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:docPr id="1" name="Рисунок 1" '+
      'descr="Схема склада, вид сверху"/></wp:inline></w:drawing></w:r></w:p>')],
    ['слайд со схемой.pptx',pptx(['План закупок'])],
    ['простой PDF.pdf',pdfObjects(['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',pdfStream('BT ET')])],
  ];
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const [name,file] of ordinary) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,reason:row?.reason,labels:row?.labels},{status:'scanned',reason:null,labels:[]},name);
    assert.deepEqual(alerts,[],name);
  }
  const both = await extractDocument(ordinary[0]![1],signal());
  assert.ok('text' in both);
  assert.match(both.text,/обязуется в течение 5 рабочих дней поставить/);
  assert.match(both.text,/обязуется в течение 10 дней поставить/);
});
