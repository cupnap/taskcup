import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {cell,courier,docx,helvetica,odt,paragraph,pdfObjects,pdfPage,pdfStream,pptx,run,xlsx} from './fixtures/office';
import {alertsOf,manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {pdf,zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_R8xK2mQv9Lp4Tz7Wn3Yc6Hb1Jd5Fs0Ga2Ue8';
const [head,rest] = [token.slice(0,22),token.slice(22)];
const signal = () => new AbortController().signal;
const utf16 = (text:string) => Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(text,'utf16le')]);
const visible = pdfStream('BT /F1 12 Tf 72 760 Td (Supplier invoice register, November 2026) Tj ET');
const pdfBase = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>'];
// Every code of the font maps to "x": a viewer draws the token, a ToUnicode-based extractor reads x's.
const lyingMap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Lie def 1 begincodespacerange <00> <FF> endcodespacerange '+
  '1 beginbfrange <20> <7E> ['+Array.from({length:95},()=>'<0078>').join(' ')+'] endbfrange endcmap CMapName currentdict /CMap defineresource pop end end';

// Each document hides the same token in a way the R3 review showed was not read before.
export const bypasses:[string,Buffer][] = [
  ['абзац Word разбит на runs форматированием.docx',docx(paragraph(run('Ключ: ')+run(head)+run(rest,'<w:b/><w:bCs/><w:color w:val="C00000"/>')))],
  ['runs Word с разметкой правописания и отступами.docx',docx('<w:p>\n  '+run(head)+'\n  <w:proofErr w:type="spellStart"/>\n  '+
    '<w:hyperlink r:id="rId9"><w:r><w:t>'+rest+'</w:t></w:r></w:hyperlink>\n</w:p>')],
  ['rich text в общей строке Excel.xlsx',xlsx(['<r><t>'+head+'</t></r><r><rPr><b/><sz val="11"/></rPr><t>'+rest+'</t></r>'],
    '<row r="1">'+cell('A1',0,true)+'</row>')],
  ['главная часть Word с другим именем.docx',docx(paragraph(run('Ключ '+token)),[],'word/main.xml')],
  ['лист Excel с другим именем.xlsx',xlsx(['Склад'],'<row r="1">'+cell('A1','Ключ '+token)+'</row>',[],'xl/worksheets/data.xml')],
  ['лишний env-файл в пакете Word.docx',docx(paragraph(run('Сверка поставщика')),[{name:'secrets/prod.env',data:'GITHUB_TOKEN='+token+'\n'}])],
  ['вложенный архив в пакете Word.docx',docx(paragraph(run('Сверка поставщика')),[
    {name:'backup/archive.zip',data:zip([{name:'deploy/prod.env',data:'GITHUB_TOKEN='+token+'\n'}])}])],
  ['описание в свойствах документа.docx',docx(paragraph(run('Сверка поставщика')),[{name:'docProps/custom.xml',data:
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"><property name="Ключ"><vt:lpwstr '+
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'+token+'</vt:lpwstr></property></Properties>'}])],
  ['стандартный блок Word.docx',docx(paragraph(run('Сверка поставщика')),[{name:'word/glossary/document.xml',data:
    '<w:glossaryDocument xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docParts><w:docPart><w:docPartBody>'+
    paragraph(run(token))+'</w:docPartBody></w:docPart></w:docParts></w:glossaryDocument>'}])],
  ['примечание Excel.xlsx',xlsx(['Склад'],'<row r="1">'+cell('A1',0,true)+'</row>',[{name:'xl/comments1.xml',data:
    '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Павел</author></authors><commentList>'+
    '<comment ref="A1" authorId="0"><text><r><rPr><b/></rPr><t>Павел:</t></r><r><t xml:space="preserve"> ключ '+token+'</t></r></text></comment>'+
    '</commentList></comments>'}])],
  ['надпись на листе Excel.xlsx',xlsx(['Склад'],'<row r="1">'+cell('A1',0,true)+'</row>',[{name:'xl/drawings/drawing1.xml',data:
    '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'+
    '<xdr:twoCellAnchor><xdr:sp><xdr:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="ru-RU"/><a:t>'+token+'</a:t></a:r></a:p></xdr:txBody></xdr:sp>'+
    '</xdr:twoCellAnchor></xdr:wsDr>'}])],
  ['примечание к слайду PowerPoint.pptx',pptx(['План закупок'],[{name:'ppt/comments/modernComment_1.xml',data:
    '<p188:cmLst xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'+
    '<p188:cm><p188:txBody><a:p><a:r><a:t>'+token+'</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>'}])],
  ['колонтитул ODT.odt',odt('<text:p>Протокол</text:p>',[],'<text:p><text:span>'+head+'</text:span><text:span text:style-name="T1">'+rest+
    '</text:span></text:p>')],
  ['CDATA в тексте Word.docx',docx(paragraph('<w:r><w:t><![CDATA['+token+']]></w:t></w:r>'))],
  ['часть Word в UTF-16.docx',zip([{name:'[Content_Types].xml',data:'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
    {name:'word/document.xml',data:utf16('<?xml version="1.0" encoding="UTF-16"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
      '<w:body>'+paragraph(run('Ключ '+token))+'</w:body></w:document>')}])],
  ['текст в бинарном OLE-объекте.docx',docx(paragraph(run('Сверка поставщика')),[{name:'word/embeddings/oleObject1.bin',
    data:Buffer.concat([Buffer.alloc(64,0),Buffer.from('GITHUB_TOKEN='+token,'latin1'),Buffer.alloc(64,0)])}])],
  ['простой ZIP-архив с конфигурацией.zip',zip([{name:'deploy/README.txt',data:'Выкладка склада\n'},{name:'deploy/prod.env',data:'GITHUB_TOKEN='+token+'\n'}])],
  ['смена шрифта в середине токена.pdf',pdfObjects([...pdfBase,pdfPage(),
    pdfStream('BT /F1 12 Tf 72 720 Td ('+head+') Tj /F2 12 Tf ('+rest+') Tj ET'),helvetica,courier])],
  ['аннотация FreeText.pdf',pdfObjects([...pdfBase,pdfPage('/Annots [7 0 R]'),visible,helvetica,courier,
    '<< /Type /Annot /Subtype /FreeText /Rect [72 600 540 640] /Contents ('+token+') /DA (/Helv 12 Tf 0 g) >>'])],
  ['значение поля формы.pdf',pdfObjects(['<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R] >> >>',pdfBase[1]!,
    pdfPage('/Annots [7 0 R]'),visible,helvetica,courier,
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (apikey) /V ('+token+') /Rect [72 600 540 640] /P 3 0 R >>'])],
  ['вложенный файл PDF.pdf',pdfObjects(['<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(prod.env) 7 0 R] >> >> >>',pdfBase[1]!,
    pdfPage(),visible,helvetica,courier,'<< /Type /Filespec /F (prod.env) /UF (prod.env) /EF << /F 8 0 R >> >>',
    pdfStream('GITHUB_TOKEN='+token+'\n','<< /Type /EmbeddedFile /Length LEN >>')])],
  ['текст после конца PDF.pdf',pdfObjects([...pdfBase,pdfPage(),visible,helvetica,courier],'\nGITHUB_TOKEN='+token+'\n')],
  ['ToUnicode подменяет видимый текст.pdf',pdfObjects([...pdfBase,pdfPage('','/F1 5 0 R'),
    pdfStream('BT /F1 12 Tf 72 720 Td ('+token+') Tj ET'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>',pdfStream(lyingMap)])],
];

test('the parser reads tokens stored in each supported document location',async ()=>{
  for (const [name,file] of bypasses) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result,name+': '+JSON.stringify(result));
    assert.ok(result.text.includes(token),name+': the token was not read: '+JSON.stringify(result.text.slice(0,400)));
    assert.equal(result.gap,undefined,name);
  }
});

test('the parser reads an embedded file linked from a PDF page annotation',async ()=>{
  const text = 'Gate inspection scheduled for Monday';
  const file = pdfObjects([...pdfBase,pdfPage('/Annots [7 0 R]'),visible,helvetica,courier,
    '<< /Type /Annot /Subtype /FileAttachment /Rect [72 600 90 620] /FS 8 0 R >>',
    '<< /Type /Filespec /F (inspection.txt) /EF << /F 9 0 R >> >>',
    pdfStream(text+'\n','<< /Type /EmbeddedFile /Length LEN >>')]);
  const result = await extractDocument(file,signal());
  assert.ok('text' in result,JSON.stringify(result));
  assert.ok(result.text.includes(text));
  assert.equal(result.gap,undefined);
});

test('the scan pipeline alerts on each document containing a token',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const ids = new Map<string,string>();
  for (const [name,file] of bypasses) {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Документы подрядчика: '+name}),201);
    const {id} = await uploadAttachment(f,issue.key,name,file);
    await waitForScan(f,id);
    ids.set(name,issue.id);
  }
  await queue.drain();
  const {rows} = await f.db.pool.query<{issue_id:string;status:string;reason:string|null;labels:string[]}>(
    'SELECT issue_id,status,reason,labels FROM security_detect_attachment_scans WHERE issue_id=ANY($1::uuid[])',[[...ids.values()]]);
  const byIssue = new Map(rows.map(row=>[row.issue_id,row]));
  const alerts = await alertsOf(f,'dlp');
  for (const [name,issueId] of ids) {
    const row = byIssue.get(issueId);
    assert.deepEqual([row?.status,row?.reason,row?.labels],['scanned',null,['accessToken']],name);
    assert.deepEqual(alerts.filter(alert=>alert.issueId===issueId).map(alert=>alert.evidence.classifications),[['accessToken']],name);
  }
});

const ordinary:[string,Buffer][] = [
  ['договор.docx',docx([
    paragraph(run('Договор поставки № 2026/114 от 2 ноября 2026 г.')),
    paragraph(run('Поставщик: ООО «Северный склад», ИНН 7701234567, КПП 770101001.')),
    paragraph(run('Сумма договора: ')+run('1 250 000,00','<w:b/>')+run(' ₽, в том числе НДС 20 % — 208 333,33 ₽.')),
    paragraph(run('Срок поставки — 14 рабочих дней. Телефон отдела снабжения: +1 202 555-0142.')),
    '<w:tbl><w:tr><w:tc>'+paragraph(run('Позиция'))+'</w:tc><w:tc>'+paragraph(run('Кол-во'))+'</w:tc><w:tc>'+paragraph(run('Цена'))+'</w:tc></w:tr>'+
    '<w:tr><w:tc>'+paragraph(run('Паллета EUR 1200×800'))+'</w:tc><w:tc>'+paragraph(run('240'))+'</w:tc><w:tc>'+paragraph(run('1 850,00'))+'</w:tc></w:tr>'+
    '<w:tr><w:tc>'+paragraph(run('Стрейч-плёнка 500 мм'))+'</w:tc><w:tc>'+paragraph(run('1200'))+'</w:tc><w:tc>'+paragraph(run('645,50'))+'</w:tc></w:tr></w:tbl>',
  ].join(''))],
  ['остатки.xlsx',xlsx(['Артикул','Наименование','Остаток','Цена'],[
    '<row r="1">'+cell('A1',0,true)+cell('B1',1,true)+cell('C1',2,true)+cell('D1',3,true)+'</row>',
    ...Array.from({length:60},(_,index)=>'<row r="'+(index+2)+'">'+cell('A'+(index+2),400120+index*7)+cell('B'+(index+2),'Короб '+(index+1))+
      cell('C'+(index+2),1000+index*13)+cell('D'+(index+2),1520.5+index)+'</row>'),
  ].join(''))],
  ['план.pptx',pptx(['План закупок на I квартал 2027','Бюджет: 4 800 000 ₽; поставщиков: 12; заказов: 340'])],
  ['протокол.odt',odt('<text:h>Протокол № 18</text:h><text:p>Присутствовали: 7 человек. Голосовали: за — 6, против — 1.</text:p>')],
  ['счёт.pdf',pdf('Invoice 2026-1184 total 1 250 000.00 RUB, due 2026-12-15, order 400120 400127 400134')],
];

test('3 ordinary contracts, workbooks, slides and PDFs are fully checked without findings',async t=>{
  for (const [name,file] of ordinary) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result && result.gap===undefined,name+': '+JSON.stringify(result).slice(0,300));
  }
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Обычные документы отдела снабжения'}),201);
  for (const [name,file] of ordinary) await waitForScan(f,(await uploadAttachment(f,issue.key,name,file)).id);
  await queue.drain();
  const {rows} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
    'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE issue_id=$1',[issue.id]);
  assert.deepEqual(rows.map(row=>[row.status,row.reason,row.labels]),ordinary.map(()=>['scanned',null,[]]));
  assert.deepEqual((await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id),[]);
});

test('3 H1 a password-protected part leaves the document marked as encrypted, not clean',async t=>{
  const encrypted = zip([{name:'notes/prod.env',data:'GITHUB_TOKEN='+token}]);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(6)|1,6);
  const central = encrypted.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
  encrypted.writeUInt16LE(encrypted.readUInt16LE(central+8)|1,central+8);
  const file = docx(paragraph(run('Сверка поставщика')),[{name:'word/embeddings/Конфигурация.zip',data:encrypted}]);
  const result = await extractDocument(file,signal());
  assert.ok('text' in result && result.text.includes('Сверка поставщика'));
  assert.equal(result.gap,'encrypted');
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Архив с паролем'}),201);
  await waitForScan(f,(await uploadAttachment(f,issue.key,'сверка.docx',file)).id);
  await queue.drain();
  const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null}>(
    'SELECT status,reason FROM security_detect_attachment_scans WHERE issue_id=$1',[issue.id]);
  assert.deepEqual(row,{status:'unscanned',reason:'encrypted'});
  const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===issue.id);
  assert.equal(alert?.evidence.unscanned,'encrypted');
});
