import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ZipFile} from 'yazl';
import {ApiError} from '../src/core/errors';
import {convertMondayWorkbook} from '../src/modules/import/providers/monday-workbook';

async function workbook(parts: Record<string,string>) {
  const archive = new ZipFile();
  for (const [name,xml] of Object.entries(parts)) archive.addBuffer(Buffer.from(xml),name);
  archive.end();
  const chunks: Buffer[] = [];
  for await (const chunk of archive.outputStream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packages = 'http://schemas.openxmlformats.org/package/2006/relationships';
const inline = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const row = (index: number,...cells: string[]) => `<row r="${index}">${cells.join('')}</row>`;
const sheet = (...rows: string[]) => `<worksheet xmlns="${ns}"><sheetData>${rows.join('')}</sheetData></worksheet>`;

test('monday Excel groups, sparse cells and updates — https://support.monday.com/hc/en-us/articles/26989749858578-Export-from-monday-to-Excel',async () => {
  const archive = await workbook({
    '_rels/.rels': `<Relationships xmlns="${packages}"><Relationship Id="root" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>
      <sheet name="Ice cream flavors" sheetId="1" r:id="sheet1"/><sheet name="Ice cream flavors-updates" sheetId="2" r:id="sheet2"/>
    </sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packages}">
      <Relationship Id="sheet1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="sheet2" Type="${rel}/worksheet" Target="/xl/worksheets/sheet2.xml"/>
      <Relationship Id="strings" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/>
    </Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><t>Name</t></si><si><r><t>Honey </t></r><r><t>Apricot</t></r></si></sst>`,
    'xl/worksheets/sheet1.xml': sheet(
      row(1,inline('A1','Ice Cream Flavors'),inline('D1','Powered by monday.com')),
      row(2,inline('A2','New Flavor Ideas')),
      row(3,'<c r="A3" t="s"><v>0</v></c>',inline('C3','Status'),inline('D3','Due Date')),
      row(4,'<c r="A4" t="s"><v>1</v></c>',inline('C4','Working on it'),'<c r="D4"><v>45830</v></c>'),
      row(5,inline('A5','Caramel apple'),inline('C5','Testing')),
      row(6,inline('E6','0/5')),
      row(8,inline('A8','Existing Flavors')),
      row(9,'<c r="A9" t="s"><v>0</v></c>',inline('C9','Status'),inline('D9','Due Date')),
      row(10,inline('A10','Salted Dark Chocolate'),inline('C10','In Stores'),inline('D10','2025-06-22')),
    ),
    'xl/worksheets/sheet2.xml': sheet(
      row(1,inline('A1','Ice Cream Flavors'),inline('B1','Updates')),
      row(2,inline('A2','Item ID'),inline('B2','Item Name'),inline('C2','Content Type'),inline('E2','User'),inline('F2','Created At'),inline('G2','Update Content')),
      row(3,'<c r="A3"><v>7529777343</v></c>',inline('B3','Honey Apricot'),inline('C3','Update'),inline('E3','Danielle Levine'),
        inline('F3','27/May/2025 03:26:42 PM'),inline('G3','flavor still being tested')),
    ),
  });
  assert.deepEqual(await convertMondayWorkbook(archive),{issues:[
    {title:'Honey Apricot',sourceId:'7529777343',status:'Working on it',dueDate:'2025-06-22',
      comments:[{body:'flavor still being tested',author:'Danielle Levine',createdAt:'2025-05-27T15:26:42.000Z'}]},
    {title:'Caramel apple',status:'Testing'},
    {title:'Salted Dark Chocolate',status:'In Stores',dueDate:'2025-06-22'},
  ],lineNumbers:[4,5,10]});
});

test('monday Excel rejects non-workbook ZIP input without extracting anything',async () => {
  await assert.rejects(convertMondayWorkbook(await workbook({'external.xml':'<nothing />'})),
    error => error instanceof ApiError && error.getStatus() === 400);
});
