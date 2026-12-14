import {zip} from './zip';

type Part = {name:string;data:string|Buffer};
const ct = 'http://schemas.openxmlformats.org/package/2006/content-types';
const rel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="'+officeRel+'"';
const core = (title:string) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties '+
  'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" '+
  'xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>'+title+'</dc:title>'+
  '<dc:creator>Инспектор Отправки</dc:creator><cp:lastModifiedBy>Редактор Документа</cp:lastModifiedBy><cp:revision>14</cp:revision>'+
  '<dcterms:created xsi:type="dcterms:W3CDTF">2026-11-02T08:15:00Z</dcterms:created>'+
  '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-11-30T17:42:00Z</dcterms:modified></cp:coreProperties>';
// Word, Excel and PowerPoint write these statistics as adjacent numbers; they must not run together.
const app = (application:string) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties '+
  'xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Template>Normal.dotm</Template>'+
  '<TotalTime>4821</TotalTime><Pages>12</Pages><Words>3184</Words><Characters>18151</Characters><Application>'+application+
  '</Application><DocSecurity>0</DocSecurity><Lines>151</Lines><Paragraphs>42</Paragraphs><CharactersWithSpaces>21293</CharactersWithSpaces>'+
  '<AppVersion>16.0000</AppVersion></Properties>';
const theme = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '+
  'name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'+
  '</a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont></a:fontScheme>'+
  '</a:themeElements></a:theme>';

const types = (overrides:[string,string][]) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="'+ct+'">'+
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
  '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>'+
  overrides.map(([part,type])=>'<Override PartName="'+part+'" ContentType="'+type+'"/>').join('')+'</Types>';
const relationships = (targets:[string,string][]) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="'+rel+'">'+
  targets.map(([type,target],index)=>'<Relationship Id="rId'+(index+1)+'" Type="'+type+'" Target="'+target+'"/>').join('')+'</Relationships>';
const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52]),Buffer.alloc(2048,0x5a)]);

export const paragraph = (runs:string) => '<w:p><w:pPr><w:pStyle w:val="Normal"/><w:spacing w:after="120"/></w:pPr>'+runs+'</w:p>';
export const run = (text:string,props='<w:rFonts w:ascii="Calibri"/><w:lang w:val="ru-RU"/>') =>
  '<w:r w:rsidR="00A1'+text.length+'"><w:rPr>'+props+'</w:rPr><w:t xml:space="preserve">'+text+'</w:t></w:r>';

// A Word document laid out like one saved by Word: styles, settings, theme, properties, a picture.
export function docx(body:string,extra:Part[]=[],main='word/document.xml') {
  return zip([
    {name:'[Content_Types].xml',data:types([['/'+main,'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
      ['/word/styles.xml','application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
      ['/docProps/core.xml','application/vnd.openxmlformats-package.core-properties+xml'],
      ['/docProps/app.xml','application/vnd.openxmlformats-officedocument.extended-properties+xml']])},
    {name:'_rels/.rels',data:relationships([[officeRel+'/officeDocument',main],
      ['http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties','docProps/core.xml'],
      [officeRel+'/extended-properties','docProps/app.xml']])},
    {name:main,data:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document '+w+'><w:body>'+body+
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1701"/></w:sectPr></w:body></w:document>'},
    {name:'word/_rels/document.xml.rels',data:relationships([[officeRel+'/styles','styles.xml'],[officeRel+'/image','media/image1.png']])},
    {name:'word/styles.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<w:styles '+w+'><w:docDefaults><w:rPrDefault><w:rPr>'+
      '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal">'+
      '<w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>'},
    {name:'word/settings.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<w:settings '+w+'><w:zoom w:percent="100"/>'+
      '<w:defaultTabStop w:val="708"/><w:rsids><w:rsidRoot w:val="00A12B34"/><w:rsid w:val="00C45D67"/></w:rsids></w:settings>'},
    {name:'word/theme/theme1.xml',data:theme},
    {name:'word/media/image1.png',data:png},
    {name:'docProps/core.xml',data:core('Договор поставки № 2026/114')},
    {name:'docProps/app.xml',data:app('Microsoft Office Word')},
    ...extra,
  ]);
}

export function xlsx(sharedStrings:string[],rows:string,extra:Part[]=[],sheet='xl/worksheets/sheet1.xml') {
  return zip([
    {name:'[Content_Types].xml',data:types([['/xl/workbook.xml','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
      ['/'+sheet,'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml']])},
    {name:'_rels/.rels',data:relationships([[officeRel+'/officeDocument','xl/workbook.xml']])},
    {name:'xl/workbook.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '+
      'xmlns:r="'+officeRel+'"><sheets><sheet name="Остатки" sheetId="1" r:id="rId1"/></sheets></workbook>'},
    {name:'xl/_rels/workbook.xml.rels',data:relationships([[officeRel+'/worksheet',sheet.replace('xl/','')],
      [officeRel+'/sharedStrings','sharedStrings.xml'],[officeRel+'/styles','styles.xml']])},
    {name:sheet,data:'<?xml version="1.0" encoding="UTF-8"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
      '<sheetData>'+rows+'</sheetData></worksheet>'},
    {name:'xl/sharedStrings.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '+
      'count="'+sharedStrings.length+'" uniqueCount="'+sharedStrings.length+'">'+sharedStrings.map(value=>value.startsWith('<') ? '<si>'+value+'</si>' :
        '<si><t>'+value+'</t></si>').join('')+'</sst>'},
    {name:'xl/styles.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
      '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00\\ &quot;₽&quot;"/></numFmts><fonts count="1"><font><sz val="11"/>'+
      '<name val="Calibri"/></font></fonts></styleSheet>'},
    {name:'xl/theme/theme1.xml',data:theme},
    {name:'docProps/core.xml',data:core('Остатки склада')},
    {name:'docProps/app.xml',data:app('Microsoft Excel')},
    ...extra,
  ]);
}

export const cell = (ref:string,value:number|string,shared=false) =>
  '<c r="'+ref+'"'+(shared ? ' t="s"' : typeof value==='number' ? ' s="1"' : ' t="inlineStr"')+'>'+
  (typeof value==='number' || shared ? '<v>'+value+'</v>' : '<is><t>'+value+'</t></is>')+'</c>';

export function pptx(slides:string[],extra:Part[]=[]) {
  return zip([
    {name:'[Content_Types].xml',data:types([['/ppt/presentation.xml','application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
      ...slides.map((_,index)=>['/ppt/slides/slide'+(index+1)+'.xml','application/vnd.openxmlformats-officedocument.presentationml.slide+xml'] as [string,string])])},
    {name:'_rels/.rels',data:relationships([[officeRel+'/officeDocument','ppt/presentation.xml']])},
    {name:'ppt/presentation.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>'},
    ...slides.map((text,index)=>({name:'ppt/slides/slide'+(index+1)+'.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<p:sld '+
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'+
      '<p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="ru-RU" dirty="0"/><a:t>'+text+'</a:t></a:r></a:p></p:txBody>'+
      '</p:sp></p:spTree></p:cSld></p:sld>'})),
    {name:'ppt/theme/theme1.xml',data:theme},
    {name:'docProps/app.xml',data:app('Microsoft Office PowerPoint')},
    ...extra,
  ]);
}

export function odt(content:string,extra:Part[]=[],header='<text:p>Протокол совещания</text:p>') {
  const office = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '+
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
  return zip([
    {name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
    {name:'META-INF/manifest.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">'+
      '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/></manifest:manifest>'},
    {name:'content.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-content '+office+'><office:body><office:text>'+content+
      '</office:text></office:body></office:document-content>'},
    {name:'styles.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-styles '+office+'><office:master-styles>'+
      '<style:master-page style:name="Standard"><style:header>'+header+'</style:header></style:master-page>'+
      '</office:master-styles></office:document-styles>'},
    {name:'meta.xml',data:'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta '+office+'><office:meta>'+
      '<meta:editing-cycles xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0">23</meta:editing-cycles>'+
      '<meta:document-statistic xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" meta:page-count="3" meta:word-count="812"/>'+
      '</office:meta></office:document-meta>'},
    ...extra,
  ]);
}

type PdfObject = string | {dict:string;data:Buffer};

// A PDF assembled object by object, for documents the simple fixture cannot express.
export function pdfObjects(objects:PdfObject[],tail='') {
  let body = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n','latin1');
  const offsets:number[] = [];
  objects.forEach((object,index)=>{
    offsets.push(body.length);
    const chunk = typeof object==='string'
      ? Buffer.from((index+1)+' 0 obj\n'+object+'\nendobj\n','latin1')
      : Buffer.concat([Buffer.from((index+1)+' 0 obj\n'+object.dict.replace('LEN',String(object.data.length))+'\nstream\n','latin1'),
        object.data,Buffer.from('\nendstream\nendobj\n','latin1')]);
    body = Buffer.concat([body,chunk]);
  });
  const xref = body.length;
  const trailer = 'xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n'+tail;
  return Buffer.concat([body,Buffer.from(trailer,'latin1')]);
}

export const pdfStream = (data:string|Buffer,dict='<< /Length LEN >>') =>
  ({dict,data:Buffer.isBuffer(data) ? data : Buffer.from(data,'latin1')});
export const helvetica = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
export const courier = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
export const pdfPage = (extra='',fonts='/F1 5 0 R /F2 6 0 R') =>
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << '+fonts+' >> >> '+extra+' >>';
