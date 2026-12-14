import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {DetectionAlert,Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {compoundFile,currentUser,filePass,wordDocument,workbook} from './fixtures/compound';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan,type Fixture} from './fixtures/security-detect';
import {zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

// Documents saved by LibreOffice 25, qpdf and 7z (recipe: fixtures/office-files/make.sh).
const real = (name:string) => readFileSync(join(__dirname,'fixtures/office-files',name));
const signal = () => new AbortController().signal;
const aws = 'AKIAQ7RT2MXL5PZ8WN3D';
const github = 'ghp_'+'R'.repeat(36);
const whole = (key:string) => new RegExp('(?:^|[^A-Za-z0-9_])'+key+'(?![A-Za-z0-9_-])');

async function extracted(name:string,file:Buffer) {
  const result = await extractDocument(file,signal());
  assert.ok('text' in result,name+': '+JSON.stringify(result));
  return result;
}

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

const odfNs = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '+
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" '+
  'xmlns:dc="http://purl.org/dc/elements/1.1/"';
const manifest = (entries:string) => '<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest '+
  'xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'+
  '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>'+entries+'</manifest:manifest>';
const content = (styles:string,body:string) => '<?xml version="1.0" encoding="UTF-8"?>\n<office:document-content '+odfNs+'>'+
  '<office:automatic-styles>'+styles+'</office:automatic-styles><office:body><office:text>'+body+'</office:text></office:body></office:document-content>';
const commonStyles = (styles:string) => '<?xml version="1.0" encoding="UTF-8"?>\n<office:document-styles '+odfNs+'><office:styles>'+
  '<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>'+
  '<style:style style:name="Standard" style:family="paragraph" style:class="text"/>'+styles+'</office:styles></office:document-styles>';
// LibreOffice writes content.xml before styles.xml: named styles are defined after the text that uses them.
const odf = (contentXml:string,stylesXml:string) => zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
  {name:'content.xml',data:contentXml},{name:'styles.xml',data:stylesXml},{name:'META-INF/manifest.xml',data:manifest('')}]);

const wordNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const wordStyles = (styles:string,defaults='') => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles '+wordNs+'>'+
  '<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/>'+defaults+'</w:rPr></w:rPrDefault></w:docDefaults>'+
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'+styles+'</w:styles>';
const charStyle = (id:string,props:string,basedOn?:string) => '<w:style w:type="character" w:customStyle="1" w:styleId="'+id+'">'+
  '<w:name w:val="'+id+'"/>'+(basedOn ? '<w:basedOn w:val="'+basedOn+'"/>' : '')+'<w:rPr>'+props+'</w:rPr></w:style>';
const paraStyle = (id:string,props:string) => '<w:style w:type="paragraph" w:customStyle="1" w:styleId="'+id+'"><w:name w:val="'+id+'"/>'+
  '<w:basedOn w:val="Normal"/><w:rPr>'+props+'</w:rPr></w:style>';
const wordRun = (text:string,props='') => '<w:r><w:rPr>'+props+'</w:rPr><w:t xml:space="preserve">'+text+'</w:t></w:r>';
const wordBody = (paragraphs:string) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document '+wordNs+'><w:body>'+
  paragraphs+'</w:body></w:document>';
// Word writes document.xml first and styles.xml later in the package.
const word = (body:string,styles:string,stylesFirst=false) => {
  const parts = [{name:'word/document.xml',data:wordBody(body)},{name:'word/styles.xml',data:styles}];
  return zip([{name:'[Content_Types].xml',data:'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
    ...(stylesFirst ? parts.reverse() : parts)]);
};
const keyParagraph = (props:string,style='',hidden='<w:rStyle w:val="Note"/>') => '<w:p><w:pPr>'+style+'</w:pPr>'+
  wordRun('Ключ доступа: '+aws.slice(0,10),props)+wordRun('XYZ',hidden)+wordRun(aws.slice(10)+' конец',props)+'</w:p>';

// Every real document of the set, read as its reader sees it. Out of class: a key broken by white or
// 1 pt characters (the reader sees them too) and a hidden text field LibreOffice does not export to DOCX.
test('real LibreOffice, qpdf and 7z documents: encrypted ones are marked, every visible key is found',async ()=>{
  const encrypted = ['enc-aes.zip','enc-aes128-objstm.pdf','enc-aes256.pdf','enc-rc4-128.pdf','enc-rc4-40.pdf','enc-user.pdf',
    'enc.doc','enc.docx','enc.odp','enc.ods','enc.odt','enc.pptx','enc.xls','enc.xlsx'];
  const withToken = ['enc-aes256-owneronly.pdf','enc-owner.pdf','enc.ppt','plain.doc','plain.docx','plain.odt','plain.pdf','plain.ppt','plain.xls'];
  const outOfClass = ['hiddenfield.docx','split-1pt.docx','split-1pt.odt','split-white.doc','split-white.docx','split-white.odt'];
  const names = readdirSync(join(__dirname,'fixtures/office-files')).filter(name=>!/\.(?:txt|sh|py)$/.test(name)).sort();
  for (const name of names) {
    const result = await extracted(name,real(name));
    if (encrypted.includes(name)) assert.equal(result.gap,'encrypted',name);
    else {
      assert.equal(result.gap,undefined,name);
      assert.equal(result.images,undefined,name);
      if (withToken.includes(name)) assert.match(result.text,whole(github),name);
      else if (!outOfClass.includes(name)) assert.match(result.text,whole(aws),name);
    }
  }
});

test('ODF documents saved with a password are reported as encrypted, never as clean',async t=>{
  const perFile = zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.spreadsheet'},
    {name:'content.xml',data:randomBytes(6000)},{name:'styles.xml',data:randomBytes(3000)},
    {name:'META-INF/manifest.xml',data:manifest('<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml" manifest:size="18234">'+
      '<manifest:encryption-data manifest:checksum-type="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha256-1k" manifest:checksum="AAAA">'+
      '<manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" manifest:initialisation-vector="AAAA"/>'+
      '<manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:key-size="32" manifest:iteration-count="100000" manifest:salt="AAAA"/>'+
      '</manifest:encryption-data></manifest:file-entry>')}]);
  const encrypted:[string,Buffer][] = [
    ['Текст LibreOffice с паролем.odt',real('enc.odt')],['Таблица LibreOffice с паролем.ods',real('enc.ods')],
    ['Презентация LibreOffice с паролем.odp',real('enc.odp')],['таблица с пофайловым шифрованием (ODF 1.2).ods',perFile],
    ['ODT с паролем внутри архива.zip',zip([{name:'readme.txt',data:'Выкладка склада\n'},{name:'протокол.odt',data:real('enc.odt')}])],
  ];
  for (const [name,file] of encrypted) assert.equal((await extracted(name,file)).gap,'encrypted',name);
  for (const name of ['plain.odt','header.odt','props-custom.odt']) assert.equal((await extracted(name,real(name))).gap,undefined,name);

  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  for (const [name,file] of encrypted.slice(0,4)) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,reason:row?.reason},{status:'unscanned',reason:'encrypted'},name);
    assert.equal(alerts.length,1,name);
    assert.equal(alerts[0]!.evidence.unscanned,'encrypted',name);
  }
});

test('Word, Excel and PowerPoint 97-2003 files with a password are reported as encrypted',async t=>{
  const encrypted:[string,Buffer][] = [
    ['Word 97 с паролем из LibreOffice.doc',real('enc.doc')],
    ['Excel 97 с паролем из LibreOffice.xls',real('enc.xls')],
    ['Word 97 с паролем, большой поток документа.doc',compoundFile([{name:'WordDocument',data:wordDocument(true,9000)},
      {name:'1Table',data:randomBytes(5000)},{name:'\x05SummaryInformation',data:randomBytes(200)}])],
    ['Excel 97 с паролем после защиты от записи.xls',compoundFile([{name:'Workbook',data:workbook([[0x0086,Buffer.alloc(0)],[0x002f,filePass]],randomBytes(6000))}])],
    ['PowerPoint 97 с паролем.ppt',compoundFile([{name:'Current User',data:currentUser(true)},{name:'PowerPoint Document',data:randomBytes(9000)},
      {name:'EncryptedSummary',data:randomBytes(300)}])],
    ['PowerPoint 97 с паролем без сводки.ppt',compoundFile([{name:'PowerPoint Document',data:randomBytes(9000)},{name:'Current User',data:currentUser(true)}])],
  ];
  for (const [name,file] of encrypted) assert.equal((await extracted(name,file)).gap,'encrypted',name);
  // LibreOffice saves PowerPoint 97 with a password unencrypted: the text stays readable and is checked.
  const readable:[string,Buffer][] = [
    ['plain.doc',real('plain.doc')],['plain.xls',real('plain.xls')],['plain.ppt',real('plain.ppt')],['enc.ppt',real('enc.ppt')],
    ['Word 97 без пароля.doc',compoundFile([{name:'WordDocument',data:Buffer.concat([wordDocument(false),Buffer.from(' '+github+' ','latin1')])}])],
    ['PowerPoint 97 без пароля.ppt',compoundFile([{name:'Current User',data:currentUser(false)},
      {name:'PowerPoint Document',data:Buffer.concat([randomBytes(64),Buffer.from(' '+github+' ','latin1'),randomBytes(5000)])}])],
  ];
  for (const [name,file] of readable) {
    const result = await extracted(name,file);
    assert.equal(result.gap,undefined,name);
    assert.match(result.text,whole(github),name);
  }

  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{alertOnPartialScan:false});
  const queue = await manualScanQueue(f);
  for (const [name,file] of [...encrypted.slice(0,2),encrypted[4]!]) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,reason:row?.reason},{status:'unscanned',reason:'encrypted'},name);
    assert.equal(alerts.length,1,name);
    assert.equal(alerts[0]!.evidence.unscanned,'encrypted',name);
  }
});

test('text hidden through a character, inherited or paragraph style reads like directly hidden text',async t=>{
  const odtSpan = (styles:string,common:string,span='Скрытый',paragraph='Standard') => odf(
    content(styles,'<text:p text:style-name="'+paragraph+'">Ключ доступа: '+aws.slice(0,10)+'<text:span text:style-name="'+span+'">XYZ</text:span>'+
      aws.slice(10)+' конец</text:p>'),commonStyles(common));
  const hiddenText = (name:string,parent='') => '<style:style style:name="'+name+'" style:family="text"'+(parent ? ' style:parent-style-name="'+parent+'"' : '')+'>'+
    (parent ? '' : '<style:text-properties text:display="none"/>')+'</style:style>';
  const documents:[string,Buffer][] = [
    ['split-charstyle.docx',real('split-charstyle.docx')],['split-charstyle.odt',real('split-charstyle.odt')],
    ['split-charstyle-parent.docx',real('split-charstyle-parent.docx')],['split-charstyle-parent.odt',real('split-charstyle-parent.odt')],
    ['split-parastyle.docx',real('split-parastyle.docx')],['split-parastyle.odt',real('split-parastyle.odt')],
    ['split-direct.docx',real('split-direct.docx')],['split-direct.odt',real('split-direct.odt')],
    ['стиль знака Word до текста.docx',word(keyParagraph(''),wordStyles(charStyle('Note','<w:vanish/>')),true)],
    ['стиль знака Word после текста.docx',word(keyParagraph(''),wordStyles(charStyle('Note','<w:vanish/>')))],
    ['стиль знака Word через basedOn.docx',word(keyParagraph(''),wordStyles(charStyle('Base','<w:vanish/>')+charStyle('Note','<w:i/>','Base')))],
    ['скрытый стиль абзаца, ключ показан прямым форматированием.docx',word(keyParagraph('<w:vanish w:val="0"/>','<w:pStyle w:val="Secret"/>',''),
      wordStyles(paraStyle('Secret','<w:vanish/>')))],
    ['скрытый стиль знака, ключ показан прямым форматированием.docx',word(keyParagraph('<w:rStyle w:val="Note"/><w:vanish w:val="0"/>'),
      wordStyles(charStyle('Note','<w:vanish/>')))],
    ['скрытые по умолчанию знаки документа.docx',word(keyParagraph('<w:vanish w:val="0"/>','',''),wordStyles('','<w:vanish/>'))],
    ['Word переключает скрытие стиля абзаца стилем знака.docx',word(keyParagraph('<w:rStyle w:val="Note"/>','<w:pStyle w:val="Secret"/>',''),
      wordStyles(paraStyle('Secret','<w:vanish/>')+charStyle('Note','<w:vanish/>')))],
    ['именованный стиль ODT после текста.odt',odtSpan('',hiddenText('Скрытый'))],
    ['автоматический стиль ODT от скрытого родителя.odt',odtSpan(hiddenText('T1','Служебный'),hiddenText('Служебный'),'T1')],
    ['цепочка родителей ODT.odt',odtSpan('',hiddenText('Служебный')+hiddenText('Примечание','Служебный')+hiddenText('Скрытый','Примечание'))],
    ['скрытый стиль абзаца ODT, ключ показан стилем текста.odt',odf(content(
      '<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Скрытый абзац"/>'+
      '<style:style style:name="T1" style:family="text"><style:text-properties text:display="true"/></style:style>',
      '<text:p text:style-name="P1"><text:span text:style-name="T1">Ключ доступа: '+aws.slice(0,10)+'</text:span>XYZ'+
      '<text:span text:style-name="T1">'+aws.slice(10)+' конец</text:span></text:p>'),
    commonStyles('<style:style style:name="Скрытый абзац" style:family="paragraph" style:parent-style-name="Standard">'+
      '<style:text-properties text:display="none"/></style:style>'))],
  ];
  for (const [name,file] of documents) {
    const {text} = await extracted(name,file);
    assert.match(text,whole(aws),name);
  }

  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const [name,file] of [documents[0]!,documents[1]!,documents[5]!]) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,labels:row?.labels},{status:'scanned',labels:['accessToken']},name);
    assert.equal(alerts.length,1,name);
  }
  // A note kept in a hidden style next to ordinary text is not a finding.
  const ordinary = word('<w:p>'+wordRun('Решили закупить ')+wordRun('черновик','<w:rStyle w:val="Note"/>')+wordRun(' 40 паллет.')+'</w:p>',
    wordStyles(charStyle('Note','<w:vanish/>')));
  const {row,alerts} = await scanned(f,queue,'протокол со скрытым примечанием.docx',ordinary);
  assert.deepEqual({status:row?.status,reason:row?.reason,labels:row?.labels,alerts},{status:'scanned',reason:null,labels:[],alerts:[]});
});

test('an ODF text with recorded changes is read as it was before the changes, like Word',async t=>{
  const tracked = (regions:string,body:string) => zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
    {name:'content.xml',data:content('','<text:tracked-changes>'+regions+'</text:tracked-changes>'+body)}]);
  const info = '<office:change-info><dc:creator>Редактор Документа</dc:creator><dc:date>2026-11-30T10:00:00</dc:date></office:change-info>';
  const documents:[string,Buffer][] = [
    ['track-del1.odt',real('track-del1.odt')],['track-ins1.odt',real('track-ins1.odt')],
    ['track-replace1.odt',real('track-replace1.odt')],['track-delall.odt',real('track-delall.odt')],
    ['удалён фрагмент на два абзаца.odt',tracked('<text:changed-region text:id="ct1"><text:deletion>'+info+
      '<text:p>'+aws.slice(10)+' конец</text:p><text:p>Второй абзац удалён целиком</text:p></text:deletion></text:changed-region>',
    '<text:p>Ключ доступа: '+aws.slice(0,10)+'<text:change text:change-id="ct1"/>и дальше текст</text:p>')],
    ['вставка через два абзаца внутри ключа.odt',tracked('<text:changed-region xml:id="ct2" text:id="ct2"><text:insertion>'+info+
      '</text:insertion></text:changed-region>','<text:p>Ключ доступа: '+aws.slice(0,10)+'<text:change-start text:change-id="ct2"/>лишнее</text:p>'+
      '<text:p>новый абзац<text:change-end text:change-id="ct2"/>'+aws.slice(10)+' конец</text:p>')],
  ];
  for (const [name,file] of documents) {
    const {text} = await extracted(name,file);
    assert.match(text,whole(aws),name);
  }
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  for (const [name,file] of documents.slice(0,2)) {
    const {row,alerts} = await scanned(f,queue,name,file);
    assert.deepEqual({status:row?.status,labels:row?.labels},{status:'scanned',labels:['accessToken']},name);
    assert.equal(alerts.length,1,name);
  }
  const ordinary = await extracted('договор с правками.odt',tracked('<text:changed-region text:id="ct3"><text:deletion>'+info+
    '<text:p>в течение 10 дней </text:p></text:deletion></text:changed-region>',
  '<text:p>Поставщик обязуется <text:change text:change-id="ct3"/>поставить товар.</text:p>'));
  assert.match(ordinary.text,/обязуется в течение 10 дней поставить/);
  assert.match(ordinary.text,/обязуется поставить товар/);
});

test('L1 a package thumbnail is not a picture of the document: LibreOffice files are not marked as checked without images',async t=>{
  for (const name of ['plain.odt','header.odt','plain.docx','enc.ods']) assert.equal((await extracted(name,real(name))).images,undefined,name);
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),randomBytes(2048)]);
  const thumbnail = await extracted('docx с эскизом.docx',zip([{name:'word/document.xml',data:wordBody(keyParagraph('','',''))},
    {name:'docProps/thumbnail.jpeg',data:Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]),randomBytes(2048)])}]));
  assert.equal(thumbnail.images,undefined);
  const picture = await extracted('odt с картинкой.odt',zip([{name:'content.xml',data:content('','<text:p>Схема склада</text:p>')},
    {name:'Pictures/1000000000000100000001000.png',data:png},{name:'Thumbnails/thumbnail.png',data:png}]));
  assert.equal(picture.images,true);

  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{ocrEnabled:true});
  const queue = await manualScanQueue(f);
  for (const name of ['plain.odt','plain.docx']) {
    const {row,alerts} = await scanned(f,queue,name,real(name));
    assert.deepEqual({status:row?.status,reason:row?.reason,labels:row?.labels},{status:'scanned',reason:null,labels:['accessToken']},name);
    assert.equal(alerts.length,1,name);
  }
});

const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageParts = (main:string,styles:string) => [
  {name:'_rels/.rels',data:'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Id="rId1" Type="'+officeRel+'/officeDocument" Target="'+main+'"/></Relationships>'},
  {name:main.replace(/[^/]*$/,'_rels/$&.rels'),data:'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Id="rId1" Type="'+officeRel+'/styles" Target="'+styles+'"/></Relationships>'},
];
const wordRoot = (body:string,root='') => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document '+wordNs+
  ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"'+
  ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'+root+'><w:body>'+body+'</w:body></w:document>';
const wordFile = (body:string,root='',styles=wordStyles('')) => zip([{name:'word/document.xml',data:wordRoot(body,root)},{name:'word/styles.xml',data:styles}]);
const split = (middle:string) => '<w:p>'+wordRun('Ключ доступа: '+aws.slice(0,10))+middle+wordRun(aws.slice(10)+' конец')+'</w:p>';

test('markup a reader does not show as text or as a break keeps the key whole',async ()=>{
  const ignorable = ' xmlns:x="urn:example:x" mc:Ignorable="w14 x"';
  const odtKey = (middle:string,extra='') => odf(content('<style:style style:name="T9" style:family="text"><style:text-properties text:display="none"/></style:style>',
    extra+'<text:p text:style-name="Standard">Ключ доступа: '+aws.slice(0,10)+middle+aws.slice(13)+' конец</text:p>'),commonStyles(''));
  const documents:[string,Buffer][] = [
    ['комментарий с пространством имён ODF не меняет разбор Word.docx',wordFile('<!-- urn:oasis:names:tc:opendocument -->'+split(wordRun('XYZ','<w:vanish/>')))],
    ['лишнее объявление пространства имён ODF.docx',wordFile(split(wordRun('XYZ','<w:vanish/>')),' xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:office:1.0"')],
    ['код поля внутри ключа.docx',wordFile('<w:p>'+wordRun('Ключ доступа: '+aws.slice(0,10))+'<w:r><w:fldChar w:fldCharType="begin"/></w:r>'+
      '<w:r><w:instrText xml:space="preserve"> QUOTE "XL5P" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>'+wordRun('XL5P')+
      '<w:r><w:fldChar w:fldCharType="end"/></w:r>'+wordRun('Z8WN3D конец')+'</w:p>')],
    ['конец диапазона перемещения внутри ключа.docx',wordFile(split('<w:moveFromRangeEnd w:id="7"/>'))],
    ['элемент игнорируемого пространства имён.docx',wordFile(split('<x:mark/>'),ignorable)],
    ['содержимое, которое Word отбрасывает.docx',wordFile(split('<x:note>'+wordRun('XYZ')+'</x:note>'),ignorable)],
    ['альтернативное содержимое внутри ключа.docx',wordFile('<w:p>'+wordRun('Ключ доступа: '+aws.slice(0,10))+'<mc:AlternateContent><mc:Choice Requires="w14">'+
      wordRun('XL5P')+'</mc:Choice><mc:Fallback>'+wordRun('XL5P')+'</mc:Fallback></mc:AlternateContent>'+wordRun('Z8WN3D конец')+'</w:p>')],
    ['фуригана над частью ключа.docx',wordFile('<w:p>'+wordRun('Ключ доступа: '+aws.slice(0,10))+'<w:r><w:ruby><w:rubyPr><w:hps w:val="10"/></w:rubyPr>'+
      '<w:rt><w:r><w:t>.</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>XL5P</w:t></w:r></w:rubyBase></w:ruby></w:r>'+wordRun('Z8WN3D конец')+'</w:p>')],
    ['надпись посреди ключа.docx',wordFile(split('<w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p>'+wordRun('Схема склада')+
      '</w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r>'))],
    ['комментарий разметки посреди ключа.docx',wordFile(split('<!-- служебная пометка -->'))],
    ['скрытый знак абзаца склеивает абзацы.docx',wordFile('<w:p><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr>'+wordRun('Ключ доступа: '+aws.slice(0,10))+
      '</w:p><w:p>'+wordRun(aws.slice(10)+' конец')+'</w:p>')],
    ['примечание LibreOffice на части ключа.odt',odtKey('<office:annotation><dc:creator>Рецензент</dc:creator><dc:date>2026-12-01T10:00:00</dc:date>'+
      '<text:p>проверить</text:p></office:annotation>XL5<office:annotation-end/>')],
    ['метка указателя на части ключа.odt',odtKey('<text:alphabetical-index-mark-start text:id="i1"/>XL5<text:alphabetical-index-mark-end text:id="i1"/>')],
    ['поле переменной посреди ключа.odt',odtKey('<text:variable-set text:name="v" office:value-type="string">XL5</text:variable-set>')],
    ['дополнительный стиль знака ODT.odt',odtKey('<text:span text:class-names="T9">XYZ</text:span>XL5')],
    ['чужой элемент tracked-changes перед правками.odt',zip([{name:'content.xml',data:content('',
      '<x:tracked-changes xmlns:x="urn:example:x"></x:tracked-changes><text:tracked-changes><text:changed-region text:id="ct1"><text:deletion>'+
      '<text:p>M</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Ключ доступа: AKIAQ7RT2<text:change text:change-id="ct1"/>'+
      'XL5PZ8WN3D конец</text:p>')}])],
  ];
  for (const [name,file] of documents) assert.match((await extracted(name,file)).text,whole(aws),name);
  const deep = 200_000;
  const nested = wordFile('<w:p>'+'<w:sdt>'.repeat(deep)+wordRun('Ключ доступа: '+aws)+'</w:sdt>'.repeat(deep)+'</w:p>');
  assert.match((await extracted('200 тысяч вложенных элементов.docx',nested)).text,whole(aws));
});

test('a decoy style part does not stand in for the styles the package names',async ()=>{
  const visible = wordStyles(charStyle('Note','<w:vanish w:val="0"/>'));
  const hidden = wordStyles(charStyle('Note','<w:vanish/>'));
  const body = {name:'word/document.xml',data:wordRoot(keyParagraph(''))};
  const documents:[string,Buffer][] = [
    ['стили под другим именем, приманка под обычным.docx',zip([...packageParts('word/document.xml','theme/main-styles.xml'),body,
      {name:'word/styles.xml',data:visible},{name:'word/theme/main-styles.xml',data:hidden}])],
    ['приманка в лишней части перед стилями.docx',zip([{name:'customXml/item9.xml',data:visible},...packageParts('word/document.xml','styles.xml'),body,
      {name:'word/styles.xml',data:hidden}])],
    ['приманка ODT перед styles.xml.odt',zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
      {name:'decoy.xml',data:commonStyles('<style:style style:name="Скрытый" style:family="text"><style:text-properties text:display="true"/></style:style>')},
      {name:'content.xml',data:content('','<text:p text:style-name="Standard">Ключ доступа: '+aws.slice(0,10)+'<text:span text:style-name="Скрытый">XYZ</text:span>'+
        aws.slice(10)+' конец</text:p>')},
      {name:'styles.xml',data:commonStyles('<style:style style:name="Скрытый" style:family="text"><style:text-properties text:display="none"/></style:style>')}])],
  ];
  for (const [name,file] of documents) assert.match((await extracted(name,file)).text,whole(aws),name);
});

test('encryption is found however the package spells or orders it, and embedded documents are read',async ()=>{
  const odtManifest = (data:string) => zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
    {name:'encrypted-package',data:randomBytes(4000)},{name:'META-INF/manifest.xml',data}]);
  const encrypted:[string,Buffer][] = [
    ['манифест с нелатинским префиксом.odt',odtManifest('<?xml version="1.0"?><мф:manifest xmlns:мф="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">'+
      '<мф:file-entry мф:full-path="encrypted-package" мф:media-type="application/vnd.oasis.opendocument.text"><мф:encryption-data>'+
      '<мф:algorithm мф:algorithm-name="http://www.w3.org/2009/xmlenc11#aes256-gcm"/></мф:encryption-data></мф:file-entry></мф:manifest>')],
    ['большая часть перед манифестом.odt',zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
      {name:'notes.txt',data:randomBytes(1_100_000).toString('hex')},{name:'encrypted-package',data:randomBytes(4000)},
      {name:'META-INF/manifest.xml',data:manifest('<manifest:file-entry manifest:full-path="encrypted-package" manifest:media-type="text/xml">'+
        '<manifest:encryption-data/></manifest:file-entry>')}])],
    ['имена потоков в другом регистре.docx',compoundFile([{name:'encryptioninfo',data:randomBytes(300)},{name:'ENCRYPTEDPACKAGE',data:randomBytes(9000)}])],
    ['поток-приманка перед зашифрованным документом.doc',compoundFile([{name:'WordDocument',data:wordDocument(false)},
      {name:'WordDocument',data:wordDocument(true,6000)},{name:'1Table',data:randomBytes(2000)}])],
  ];
  for (const [name,file] of encrypted) assert.equal((await extracted(name,file)).gap,'encrypted',name);
  const embedded = zip([{name:'word/document.xml',data:wordRoot('<w:p>'+wordRun('Ключ выкладки: '+github)+'</w:p>')}]);
  const native = Buffer.alloc(4);
  const label = Buffer.from('\x02\x00отчёт.docx\x00C:\\Temp\\отчёт.docx\x00\x00\x00\x03\x00','latin1');
  const temp = Buffer.from('C:\\Temp\\x.docx\x00','latin1');
  const sizes = [Buffer.alloc(4),Buffer.alloc(4)];
  sizes[0]!.writeUInt32LE(temp.length); sizes[1]!.writeUInt32LE(embedded.length);
  const ole = Buffer.concat([native,label,sizes[0]!,temp,sizes[1]!,embedded]);
  ole.writeUInt32LE(ole.length-4);
  for (const [name,file] of [
    ['пакет OLE внутри Word 97.doc',compoundFile([{name:'WordDocument',data:wordDocument(false)},{name:'Package',data:embedded}])],
    ['объект Ole10Native внутри Word 97.doc',compoundFile([{name:'WordDocument',data:wordDocument(false)},{name:'\x01Ole10Native',data:ole}])],
  ] as [string,Buffer][]) assert.match((await extracted(name,file)).text,whole(github),name);
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),randomBytes(2048)]);
  const shown = await extracted('эскиз показан в тексте.odt',zip([{name:'content.xml',data:content('',
    '<text:p>Схема:<draw:frame><draw:image xlink:href="Thumbnails/thumbnail.png"/></draw:frame></text:p>')},{name:'Thumbnails/thumbnail.png',data:png}]));
  assert.equal(shown.images,true);
});
