import {localeDirection, documentToText,formSurfaceText,markdownToDocument,visibleFormFields,type AppLocale,type FormAnswers,type FormField,type IssueForm} from '@taskcup/shared';
import PDFDocument from 'pdfkit';
import {Readable} from 'node:stream';
import {setImmediate as yieldThread} from 'node:timers/promises';
import {ZipFile} from 'yazl';
import {localizedPdfFonts, registerPdfFonts} from '../../core/pdf-fonts';

export type ExportLanguage=AppLocale;
export type WorkbookCell=string|number|boolean;
type Row=readonly WorkbookCell[];
type Copy=ReturnType<typeof formSurfaceText>;

const responseStatus=(copy:Copy,status:IssueForm['status'])=>copy[status==='submitted'?'responseSubmitted':status];

function* rows(key:string,form:IssueForm,copy:Copy):Generator<Row> {
  yield [form.name];
  if (form.description) yield ['',form.description];
  yield [copy.issue,key];
  yield [copy.status,responseStatus(copy,form.status)];
  if (form.submitter) yield [copy.submittedBy,form.submitter.name];
  const files=new Map(form.attachments?.map(file=>[file.id,file.name]));
  for (const field of visibleFormFields(form.fields,form.answers)) {
    const answer=form.answers[field.id];
    if (field.kind==='table') {
      yield [field.label,...(field.columns??[])];
      if (Array.isArray(answer)) for (const line of answer)
        if (Array.isArray(line)) yield ['',...line];
      continue;
    }
    if (field.kind==='section') {
      yield [field.label,documentToText(markdownToDocument(field.content??''))];
      continue;
    }
    const value=answerCell(field,answer,files);
    yield [field.label,answer==null || Array.isArray(answer) && value==='' ? '—' : value];
  }
}

export function answerCell(field:FormField,answer:FormAnswers[string]|undefined,files:ReadonlyMap<string,string>):WorkbookCell {
  const label=(value:string)=>field.options.find(option=>option.value===value)?.label??value;
  if (!Array.isArray(answer)) return typeof answer==='string'?label(answer):answer??'';
  if (field.kind==='table') return answer.filter(Array.isArray).map(line=>line.join(' | ')).join('\n');
  const values=answer.filter((value):value is string=>typeof value==='string');
  return field.kind==='attachment'?values.flatMap(id=>files.get(id)??[]).join('\n'):values.map(label).join(', ');
}

export function responseWorkbookLabels(language:ExportLanguage,status?:IssueForm['status']) {
  const copy=formSurfaceText(language);
  return {header:[copy.issue,copy.form,copy.status],status:status?responseStatus(copy,status):''};
}

const regular=()=>require.resolve('@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf');
const bold=()=>require.resolve('@expo-google-fonts/noto-sans/700Bold/NotoSans_700Bold.ttf');
const pdfText=(value:WorkbookCell,copy:Copy)=>typeof value==='boolean'?(value?copy.yes:copy.no):String(value);
export function writeFormPdf(key:string,form:IssueForm,language:ExportLanguage) {
  const copy=formSurfaceText(language);
  const pdf=new PDFDocument({size:'A4',margin:48,info:{Title:form.name,Creator:'Taskcup'}});
  registerPdfFonts(pdf, localizedPdfFonts(language) ?? {regular: [regular()], bold: [bold()]});
  // An explicit feature list keeps right-to-left shaping across word boundaries.
  const options: PDFKit.Mixins.TextOptions = localeDirection(language) === 'rtl'
    ? {align: 'right', features: []} : {align: 'left'};
  void (async ()=>{
    let heading=true;
    for (const [label,...values] of rows(key,form,copy)) {
      if (pdf.destroyed) return;
      if (heading) {
        pdf.font('Strong').fontSize(21).fillColor('#102640').text(String(label), options);
        pdf.moveDown(.5);
        heading=false;
        continue;
      }
      if (label) {
        if (pdf.y>pdf.page.height-pdf.page.margins.bottom-44) pdf.addPage();
        pdf.font('Strong').fontSize(11).fillColor('#102640').text(String(label), options);
      }
      if (values.length) pdf.font('Text').fontSize(10).fillColor('#202a36').text(values.map(value=>pdfText(value,copy)).join('   |   '), options);
      if (label) pdf.moveDown(.55);
      await yieldThread();
    }
    pdf.end();
  })().catch(error=>pdf.destroy(error instanceof Error?error:Error('Could not render form')));
  return pdf;
}

const partsPrefix='http://schemas.openxmlformats.org/package/2006/';
const officePrefix='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const spreadsheetNamespace='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const xlsxParts={
  '[Content_Types].xml':`<Types xmlns="${partsPrefix}content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
    <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  </Types>`,
  '_rels/.rels':`<Relationships xmlns="${partsPrefix}relationships">
    <Relationship Id="rId1" Type="${officePrefix}/officeDocument" Target="xl/workbook.xml"/>
  </Relationships>`,
  'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${partsPrefix}relationships">
    <Relationship Id="rId1" Type="${officePrefix}/worksheet" Target="worksheets/sheet1.xml"/>
    <Relationship Id="rId2" Type="${officePrefix}/styles" Target="styles.xml"/>
  </Relationships>`,
  'xl/styles.xml':`<styleSheet xmlns="${spreadsheetNamespace}">
    <fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
    <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
    <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="4">
      <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
      <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
      <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
      <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    </cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  </styleSheet>`,
};

function encodeCellText(text:string) {
  return text.replace(/_x[0-9a-f]{4}_/gi,match=>'_x005F_'+match.slice(1))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,
      char=>'_x'+char.charCodeAt(0).toString(16).padStart(4,'0')+'_')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

function columnAddress(column:number) {
  let name='';
  for (let digit=column+1;digit>0;digit=Math.floor((digit-1)/26))
    name=String.fromCharCode(65+(digit-1)%26)+name;
  return name;
}

function excelText(text:string) {
  const normalized=text.replace(/\r\n?/g,'\n')
    .replace(/^[\s\p{Cc}\p{Cf}]+/u,prefix=>prefix.replace(/[\p{Cc}\p{Cf}]/gu,''));
  // Excel stores at most 32,767 UTF-16 code units in a cell.
  const bounded=normalized.slice(0,32767);
  return /[\uD800-\uDBFF]$/.test(bounded)?bounded.slice(0,-1):bounded;
}

async function* sheet(source:Iterable<Row>|AsyncIterable<Row>,bulk=false) {
  yield xml+`<worksheet xmlns="${spreadsheetNamespace}">
    <cols><col min="1" max="1" width="${bulk?18:36}" customWidth="1"/><col min="2" max="${bulk?16384:11}" width="48" customWidth="1"/></cols>
    <sheetData>`;
  let index=0;
  for await (const cells of source) {
    const row=++index;
    yield `<row r="${row}">${cells.map((value,column)=>{
      if (bulk && value==='') return '';
      const address=columnAddress(column)+row;
      let styleIndex=(bulk?row===1:column===0)?1:0;
      if (typeof value==='string') {
        value=excelText(value);
        // Styles 2 and 3 preserve the regular and bold formats with quotePrefix enabled.
        if (/^\s*[=+@＝＋＠－-]/u.test(value)) styleIndex+=2;
      }
      const style=styleIndex?` s="${styleIndex}"`:'';
      if (typeof value==='number') return `<c r="${address}"${style}><v>${value}</v></c>`;
      if (typeof value==='boolean') return `<c r="${address}"${style} t="b"><v>${value?1:0}</v></c>`;
      return `<c r="${address}"${style} t="inlineStr"><is><t xml:space="preserve">${encodeCellText(value)}</t></is></c>`;
    }).join('')}</row>`;
  }
  yield '</sheetData></worksheet>';
}

function workbookStream(source:Iterable<Row>|AsyncIterable<Row>,sheetName:string,bulk=false) {
  const zip=new ZipFile();
  // Yazl supplies a PassThrough, while its declarations expose only ReadableStream.
  const output=zip.outputStream as Readable;
  const workbook=`<workbook xmlns="${spreadsheetNamespace}" xmlns:r="${officePrefix}">
    <sheets><sheet name="${encodeCellText(sheetName).replaceAll('"','&quot;')}" sheetId="1" r:id="rId1"/></sheets>
  </workbook>`;
  for (const [name,value] of Object.entries({...xlsxParts,'xl/workbook.xml':workbook}))
    zip.addBuffer(Buffer.from(xml+value),name);
  const contents=Readable.from(sheet(source,bulk));
  zip.addReadStream(contents,'xl/worksheets/sheet1.xml');
  contents.on('error',error=>output.destroy(error));
  output.once('close',()=>contents.destroy());
  zip.on('error',error=>output.destroy(error));
  zip.end();
  return output;
}

export function writeFormXlsx(key:string,form:IssueForm,language:ExportLanguage) {
  const copy=formSurfaceText(language);
  return workbookStream(rows(key,form,copy),copy.sheet);
}

export function writeBulkFormXlsx(source:AsyncIterable<Row>,language:ExportLanguage) {
  return workbookStream(source,formSurfaceText(language).bulkSheet,true);
}
