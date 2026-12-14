import {createWriteStream} from 'node:fs';
import {once} from 'node:events';
import {stat} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {ZipFile} from 'yazl';

const subjects = ['Сверить накладную','Перенести окно доставки','Уточнить стоимость тарифа','Согласовать возврат','Проверить остатки','Внести адрес в реестр'];
const title = (index:number) => `${subjects[index%subjects.length]} № ${4875+7919*index}`;
const body = (index:number) => index%17===0 ? '' :
  `Получатель: ${index%2?'Петров':'Кузнецова'}. Маршрут ${index%293}, окно ${index%8+9}:00. Склад ждёт подтверждения от экспедитора, рейс ${index*31%9973}.`;
const xml = (s:string) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const statuses = ['Working on it','Done','Stuck'];
function batchCode(i:number) {
  let x = (i+1)*2654435761 >>> 0;
  let out = '';
  for (let k=0;k<75;k++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out += x.toString(16).padStart(8,'0'); }
  return out;
}
function boardRow(i:number,line:number) {
  return `<row r="${line}"><c r="A${line}" t="s"><v>${3+statuses.length+i}</v></c><c r="B${line}" t="s"><v>${3+i%3}</v></c>`+
    `<c r="C${line}" t="inlineStr"><is><t>${xml(body(i))} Код партии: ${batchCode(i)}</t></is></c><c r="D${line}"><v>${7500000000+i}</v></c></row>`;
}

export async function writeMondayWorkbook(path:string,{rows=266_359,withUpdates=false} = {}) {
  let expanded = 0;
  function* measure(parts:Iterable<string>) {
    for (const part of parts) {
      expanded += Buffer.byteLength(part);
      yield part;
    }
  }
  const zip = new ZipFile();
  const out = createWriteStream(path);
  zip.outputStream.pipe(out);
  const parts:Record<string,string> = {
    '[Content_Types].xml':'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels':`<Relationships><Relationship Id="root" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`<workbook xmlns:r="${rel}"><sheets><sheet name="Доставка" r:id="1"/>${
      withUpdates ? '<sheet name="Доставка-updates" r:id="2"/>' : ''}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships><Relationship Id="1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="3" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/>${
      withUpdates ? `<Relationship Id="2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/>` : ''}</Relationships>`,
  };
  for (const [name,value] of Object.entries(parts)) {
    const bytes = Buffer.from(value);
    expanded += bytes.length;
    zip.addBuffer(bytes,name);
  }
  zip.addReadStream(Readable.from(measure((function* () {
    yield `<sst count="${rows}">`;
    yield `<si><t>Name</t></si><si><t>Status</t></si><si><t>Description</t></si>`;
    for (const s of statuses) yield `<si><t>${s}</t></si>`;
    for (let i=0;i<rows;i++) yield `<si><t>${xml(title(i))}</t></si>`;
    yield '</sst>';
  })())),'xl/sharedStrings.xml');
  zip.addReadStream(Readable.from(measure((function* () {
    yield '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Доставка</t></is></c></row>';
    yield '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c><c r="D2" t="inlineStr"><is><t>Item ID</t></is></c></row>';
    for (let i=0;i<rows;i++) yield boardRow(i,i+3);
    yield '</sheetData></worksheet>';
  })())),'xl/worksheets/sheet1.xml');
  if (withUpdates) zip.addReadStream(Readable.from(measure(updateRows(rows))),'xl/worksheets/sheet2.xml');
  zip.end();
  await once(out,'finish');
  return {rows,bytes:(await stat(path)).size,expanded};
}

function* updateRows(rows:number) {
  const cell = (value:string) => `<c t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
  yield '<worksheet><sheetData><row>'+['Item ID','Item Name','Update Content','User','Created At'].map(cell).join('')+'</row>';
  for (let index=0;index<rows;index++) {
    yield '<row>'+[`${7500000000+index}`,title(index),'Подтверждена отправка. '+body(index),'Экспедитор','9/Dec/2026 9:15:00 AM']
      .map(cell).join('')+'</row>';
  }
  yield '</sheetData></worksheet>';
}

