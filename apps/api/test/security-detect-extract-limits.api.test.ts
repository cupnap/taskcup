import assert from 'node:assert/strict';
import {request} from 'node:http';
import {test} from 'node:test';
import {createDeflate} from 'node:zlib';
import type {Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {docx,paragraph,pdfObjects,pdfStream,run} from './fixtures/office';
import {alertsOf,manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {pdf,zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_V3nT8qLw2Zk6Rb9Xm4Hc1Jp7Ds5Fy0Ga3Ue2';
const signal = () => new AbortController().signal;

async function deflated(total:number,chunk:Buffer) {
  const stream = createDeflate({level:9});
  const out:Buffer[] = [];
  stream.on('data',(part:Buffer)=>out.push(part));
  const done = new Promise(resolve=>stream.on('end',resolve));
  for (let written=0;written<total;written+=chunk.length)
    if (!stream.write(chunk)) await new Promise(resolve=>stream.once('drain',resolve));
  stream.end();
  await done;
  return Buffer.concat(out);
}

const page = (fonts='') => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R'+
  (fonts ? ' /Resources << /Font << /F1 5 0 R >> >>' : '')+' >>';

// The review's bombs: a TrueType program and a page content stream of 1.4 GB, deflated to 1.4 MB each.
async function bombs() {
  const font = await deflated(1_400_000_000,Buffer.alloc(16_000_000,0));
  const content = await deflated(1_400_000_000,Buffer.from('0 0 m 1 1 l S\n'.repeat(1_000_000),'latin1'));
  return {
    font:pdfObjects(['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',page('F1'),
      pdfStream('BT /F1 12 Tf 72 720 Td (Supplier) Tj ET'),
      '<< /Type /Font /Subtype /TrueType /BaseFont /Bomb /FirstChar 32 /LastChar 126 /FontDescriptor 6 0 R >>',
      '<< /Type /FontDescriptor /FontName /Bomb /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 '+
        '/CapHeight 700 /StemV 80 /FontFile2 7 0 R >>',
      pdfStream(font,'<< /Length LEN /Filter /FlateDecode >>')]),
    content:pdfObjects(['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',page(),
      pdfStream(content,'<< /Length LEN /Filter /FlateDecode /DecodeParms << /Columns 1 >> >>')]),
  };
}

// Zips within zips, each level sixteen copies of the one below: 2 GB of zeros in about 2 MB.
function nestedZipBomb() {
  let level = zip([{name:'zeros.bin',data:Buffer.alloc(8_000_000,0)}]);
  for (let depth=0;depth<2;depth++) level = zip(Array.from({length:16},(_,index)=>({name:'part'+index+'.zip',data:level})));
  return level;
}

function health() {
  return new Promise<number>((resolve,reject)=>{
    const call = request({socketPath:process.env.SECURITY_DETECT_EXTRACT_SOCKET,path:'/health'},reply=>{ reply.resume(); resolve(reply.statusCode ?? 0); });
    call.on('error',reject);
    call.end();
  });
}

const normal = docx(paragraph(run('Ключ доступа поставщика: '+token)));

test('decompression bombs are rejected for their limits and the parser keeps serving the next document',async ()=>{
  const {font,content} = await bombs();
  assert.ok(font.length<2_000_000 && content.length<3_000_000);
  const deep = Array.from({length:8}).reduce<Buffer>(inner=>zip([{name:'архив.zip',data:inner}]),zip([{name:'prod.env',data:'GITHUB_TOKEN='+token}]));
  const parts = zip(Array.from({length:3000},(_,index)=>({name:'items/'+index+'.txt',data:'Позиция '+index})));
  const zipBomb = docx(paragraph(run('Сверка')),[{name:'word/media/blob.bin',data:Buffer.alloc(60_000_000,0x41)}]);
  for (const [name,file] of [['font',font],['content',content],['nested zip',nestedZipBomb()],['zip',zipBomb],['parts',parts]] as const) {
    const begin = performance.now();
    assert.deepEqual(await extractDocument(file,signal()),{reason:'limitsExceeded'},name);
    assert.ok(performance.now()-begin<15_000,name+' took '+Math.round(performance.now()-begin)+' ms');
    assert.equal(await health(),200,'the parser is still running after the '+name+' bomb');
  }
  const nested = await extractDocument(deep,signal());
  assert.ok('text' in nested,'nesting beyond the limit is a partial check, not a failure');
  assert.equal(nested.gap,'embeddedDocument');
  const results = await Promise.all([font,content,font,content].map(file=>extractDocument(file,signal())));
  assert.deepEqual(results,Array.from({length:4},()=>({reason:'limitsExceeded'})));
  const after = await extractDocument(normal,signal());
  assert.ok('text' in after && after.text.includes(token),'a normal document is checked after the bombs: '+JSON.stringify(after).slice(0,200));
  const afterPdf = await extractDocument(pdf('Supplier access key '+token),signal());
  assert.ok('text' in afterPdf && afterPdf.text.includes(token));
});

test('2 a bomb upload is marked as rejected for its limits once, with an alert, and is not retried',async t=>{
  const {font} = await bombs();
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Счёт поставщика в PDF'}),201);
  const bomb = await uploadAttachment(f,issue.key,'счёт.pdf',font);
  const next = await uploadAttachment(f,issue.key,'договор.docx',normal);
  await waitForScan(f,bomb.id);
  await waitForScan(f,next.id);
  await queue.drain();
  const {rows} = await f.db.pool.query<{attachment_id:string;status:string;reason:string|null;labels:string[];extractor_failures:number}>(
    'SELECT attachment_id,status,reason,labels,extractor_failures FROM security_detect_attachment_scans WHERE issue_id=$1',[issue.id]);
  const byId = new Map(rows.map(row=>[row.attachment_id,row]));
  assert.deepEqual(byId.get(bomb.id),{attachment_id:bomb.id,status:'unscanned',reason:'limitsExceeded',labels:[],extractor_failures:0});
  assert.deepEqual(byId.get(next.id),{attachment_id:next.id,status:'scanned',reason:null,labels:['accessToken'],extractor_failures:0});
  const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===issue.id);
  assert.deepEqual([alert?.evidence.classifications,alert?.evidence.unscanned],[['accessToken'],'limitsExceeded']);
  const card = await response<Issue & {extensions:{attachmentScans?:Record<string,{reason:string}>}}>(
    await f.request(f.member,'/issues/'+issue.key),200);
  assert.equal(card.extensions.attachmentScans?.[bomb.id]?.reason,'limitsExceeded');
});
