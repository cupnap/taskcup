import {documentToText, type DocBlock, type DocInline, type DocMark, type RenderContext, type RichDocument} from '@taskcup/shared';
import {ApiError} from '../../core';

const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function packageParts(path: string, mime: string, extras: Record<string, string> = {}) {
  return {
    '[Content_Types].xml': xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>' + mime + '</Types>',
    '_rels/.rels': xml + '<Relationships xmlns="' + rels + '">'
      + '<Relationship Id="rId1" Type="' + officeRels + 'officeDocument" Target="' + path + '"/></Relationships>',
    ...extras,
  };
}
function contentType(path: string, type: string) {
  return '<Override PartName="/' + path + '" ContentType="application/vnd.openxmlformats-officedocument.' + type + '+xml"/>';
}
const workbook = 'xl/workbook.xml';
const sheet = 'xl/worksheets/sheet1.xml';
const doc = 'word/document.xml';

export const excelDocument = {
  path: sheet,
  start: xml + '<worksheet xmlns="' + spreadsheet + '"><sheetData>',
  end: '</sheetData></worksheet>',
  parts: packageParts(workbook, contentType(workbook, 'spreadsheetml.sheet.main') + contentType(sheet, 'spreadsheetml.worksheet'), {
    [workbook]: xml + '<workbook xmlns="' + spreadsheet + '" xmlns:r="' + officeRels.slice(0, -1) + '">'
      + '<sheets><sheet name="Issues" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': xml + '<Relationships xmlns="' + rels + '">'
      + '<Relationship Id="rId1" Type="' + officeRels + 'worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  }),
};
export const wordDocument = {
  path: doc,
  start: xml + '<w:document xmlns:w="' + word + '"><w:body>',
  end: '</w:body></w:document>',
  parts: packageParts(doc, contentType(doc, 'wordprocessingml.document.main')),
};

const entities: Record<string, string> = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;'};
export function escapeXml(value: string) {
  return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replace(/[&<>"']/g, character => entities[character]!);
}

export function excelRow(values: readonly (string | number | null)[]) {
  if (values.length > 16_384)
    throw new ApiError(422, 'EXPORT_COLUMN_LIMIT', 'This workbook exceeds the Excel column limit');
  return '<row>' + values.map(value => {
    if (typeof value === 'number' && Number.isFinite(value)) return '<c><v>' + value + '</v></c>';
    if (value === null) return '<c/>';
    const text = String(value);
    if (text.length > 32_767)
      throw new ApiError(422, 'EXPORT_CELL_LIMIT', 'A field is too long for Excel. Use CSV or JSON to retain its full contents.');
    // Excel decodes _xHHHH_ sequences even in inline text, so escape the literal prefix.
    return '<c t="inlineStr"><is><t xml:space="preserve">' + escapeXml(text.replace(/_x[\da-f]{4}_/gi, match => '_x005F_' + match.slice(1)))
      + '</t></is></c>';
  }).join('') + '</row>';
}

function wordRun(text: string, properties = '') {
  const lines = text.split(/\r\n|\n|\r/u);
  return '<w:r>' + (properties ? '<w:rPr>' + properties + '</w:rPr>' : '')
    + lines.map(line => '<w:t xml:space="preserve">' + escapeXml(line) + '</w:t>').join('<w:br/>') + '</w:r>';
}

export function paragraph(text: string, heading = false) {
  return '<w:p>' + wordRun(text, heading ? '<w:b/><w:sz w:val="32"/>' : '') + '</w:p>';
}

function wordProperties(mark: DocMark) {
  switch (mark.type) {
    case 'strong': return '<w:b/>';
    case 'em': return '<w:i/>';
    case 'underline': return '<w:u w:val="single"/>';
    case 'strike': return '<w:strike/>';
    case 'code': return '<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/>';
    case 'subsup': return '<w:vertAlign w:val="' + (mark.attrs.type === 'sub' ? 'subscript' : 'superscript') + '"/>';
    case 'textColor':
    case 'backgroundColor': {
      const color = /^#([a-f\d]{6})$/iu.exec(mark.attrs.color)?.[1];
      if (!color) return '';
      return mark.type === 'textColor' ? '<w:color w:val="' + color + '"/>' : '<w:shd w:fill="' + color + '"/>';
    }
    default: return '';
  }
}

export function renderWordDocument(document: RichDocument, context: RenderContext) {
  const text = (block: DocBlock) => documentToText({...document, content: [block]}, context);
  const inline = (items: DocInline[] | undefined, bold = false) => (items ?? []).map(item => {
    if (item.type === 'hardBreak') return '<w:r><w:br/></w:r>';
    const value = item.type === 'text' ? item.text : text({type: 'paragraph', content: [item]});
    const properties = item.type === 'text' ? (item.marks ?? []).map(wordProperties).join('') : '';
    return wordRun(value, (bold ? '<w:b/><w:sz w:val="28"/>' : '') + properties);
  }).join('');
  function render(blocks: DocBlock[]): string {
    return blocks.map(block => {
      switch (block.type) {
        case 'paragraph':
        case 'heading':
          return '<w:p>' + inline(block.content, block.type === 'heading') + '</w:p>';
        case 'blockquote':
        case 'panel':
          return render(block.content);
        case 'expand':
          return paragraph(block.attrs?.title ?? '', true) + render(block.content);
        case 'table': {
          const rows = block.content.map(row => '<w:tr>' + row.content.map(cell => '<w:tc>'
            + ((cell.attrs?.colspan ?? 1) > 1 ? '<w:tcPr><w:gridSpan w:val="' + cell.attrs!.colspan + '"/></w:tcPr>' : '')
            + (render(cell.content) || '<w:p/>') + '</w:tc>').join('') + '</w:tr>').join('');
          const columns = Math.max(...block.content.map(row => row.content.reduce((count, cell) => count + (cell.attrs?.colspan ?? 1), 0)));
          const grid = '<w:tblGrid>' + '<w:gridCol/>'.repeat(Math.max(columns, 1)) + '</w:tblGrid>';
          return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>' + grid + rows + '</w:tbl><w:p/>';
        }
        default:
          return paragraph(text(block));
      }
    }).join('');
  }
  return render(document.content);
}
