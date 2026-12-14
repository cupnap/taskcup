import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {inflateRawSync} from 'node:zlib';
import type {FormExportJob} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;

async function waitForExport(f:Fixture,route:string,queued:FormExportJob) {
  let job=queued;
  for (let i=0;i<150 && ['queued','running'].includes(job.state);i++) {
    await delay(150);
    job=await response<FormExportJob>(await f.request(f.admin,route+'/'+job.id),200);
  }
  assert.ok(['completed','failed'].includes(job.state),JSON.stringify(job));
  return job;
}

async function getWorkbook(download:Response) {
  assert.equal(download.status,200,download.status===200?undefined:await download.text());
  assert.match(download.headers.get('content-type')??'',/spreadsheetml/);
  assert.match(download.headers.get('cache-control')??'',/no-store/);
  return Buffer.from(await download.arrayBuffer());
}

function workbookPart(book:Buffer,part='xl/worksheets/sheet1.xml') {
  const end=book.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
  assert.ok(end>=0,'valid XLSX archive');
  let offset=book.readUInt32LE(end+16);
  while (book.readUInt32LE(offset)===0x02014b50) {
    const nameSize=book.readUInt16LE(offset+28);
    const name=book.toString('utf8',offset+46,offset+46+nameSize);
    if (name===part) {
      const entry=book.readUInt32LE(offset+42);
      const start=entry+30+book.readUInt16LE(entry+26)+book.readUInt16LE(entry+28);
      return inflateRawSync(book.subarray(start,start+book.readUInt32LE(offset+20))).toString();
    }
    offset+=46+nameSize+book.readUInt16LE(offset+30)+book.readUInt16LE(offset+32);
  }
  assert.fail('Missing XLSX part: '+part);
}

async function getSheet(download:Response) {
  return workbookPart(await getWorkbook(download));
}

export {waitForExport, getWorkbook, workbookPart, getSheet};
