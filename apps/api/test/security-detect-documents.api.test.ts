import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {connect} from 'node:net';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {extractDocument} from '../src/modules/security-detect/extract/extract';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {withWebhookEnv} from './fixtures/webhooks';
import {pdf,pdfPages,zip} from './fixtures/zip';
import {issueFixture,response} from './issues-fixture';

const token = 'ghp_'+'D'.repeat(36);
const signal = () => new AbortController().signal;
const contentTypes = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const documents:[string,Buffer][] = [
  ['договор.docx',zip([{name:'[Content_Types].xml',data:contentTypes},
    {name:'word/document.xml',data:'<w:document><w:body><w:p><w:r><w:t>Ключ доступа: '+token+'</w:t></w:r></w:p></w:body></w:document>'}])],
  ['остатки.xlsx',zip([{name:'[Content_Types].xml',data:contentTypes},
    {name:'xl/sharedStrings.xml',data:'<sst><si><t>Склад</t></si><si><t>'+token+'</t></si></sst>'}])],
  ['план.pptx',zip([{name:'[Content_Types].xml',data:contentTypes},
    {name:'ppt/slides/slide1.xml',data:'<p:sld><a:p><a:r><a:t>'+token+'</a:t></a:r></a:p></p:sld>'}])],
  ['протокол.odt',zip([{name:'mimetype',data:'application/vnd.oasis.opendocument.text'},
    {name:'content.xml',data:'<office:document-content><text:p>'+token+'</text:p></office:document-content>'}])],
  ['отчёт.pdf',pdf('Access key '+token)],
];

test('3 text is extracted from PDF and Office files in an isolated process; bombs and broken files are marked, not fatal',async t=>{
  for (const [name,file] of documents) {
    const result = await extractDocument(file,signal());
    assert.ok('text' in result && result.text.includes(token),name+': '+JSON.stringify(result).slice(0,200));
  }
  const bomb = zip([{name:'[Content_Types].xml',data:contentTypes},{name:'word/document.xml',data:Buffer.alloc(60_000_000,0x41)}]);
  assert.ok(bomb.length<200_000);
  assert.deepEqual(await extractDocument(bomb,signal()),{reason:'limitsExceeded'});
  const lying = zip([{name:'[Content_Types].xml',data:contentTypes},
    {name:'word/document.xml',data:Buffer.alloc(30_000_000,0x42),declaredSize:1000}]);
  assert.deepEqual(await extractDocument(lying,signal()),{reason:'parseError'});
  assert.deepEqual(await extractDocument(Buffer.from('%PDF-1.7\n'+'мусор '.repeat(100)),signal()),{reason:'parseError'});
  assert.deepEqual(await extractDocument(Buffer.concat([Buffer.from('PK\x03\x04'),Buffer.alloc(200,7)]),signal()),{reason:'parseError'});
  const archive = await extractDocument(zip([{name:'notes.txt',data:'текст '+token}]),signal());
  assert.ok('text' in archive && archive.text.includes(token),'a plain archive is read entry by entry');

  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Документы подрядчика'}),201);
  const uploaded = new Map<string,string>();
  for (const [name,file] of [...documents,['бомба.docx',bomb] as [string,Buffer]]) {
    const {id} = await uploadAttachment(f,issue.key,name,file);
    await waitForScan(f,id);
    uploaded.set(name,id);
  }
  await queue.drain();
  const {rows} = await f.db.pool.query<{attachment_id:string;status:string;reason:string|null;labels:string[]}>(
    'SELECT attachment_id,status,reason,labels FROM security_detect_attachment_scans WHERE issue_id=$1',[issue.id]);
  const byId = new Map(rows.map(row=>[row.attachment_id,row]));
  for (const [name] of documents) assert.deepEqual(
    [byId.get(uploaded.get(name)!)?.status,byId.get(uploaded.get(name)!)?.labels],['scanned',['accessToken']],name);
  assert.deepEqual([byId.get(uploaded.get('бомба.docx')!)?.status,byId.get(uploaded.get('бомба.docx')!)?.reason],['unscanned','limitsExceeded']);
  const [alert] = (await alertsOf(f,'dlp')).filter(item=>item.issueId===issue.id);
  assert.deepEqual([alert?.evidence.count,alert?.evidence.classifications,alert?.evidence.unscanned],[6,['accessToken'],'limitsExceeded']);
});

test('GE1 a PDF with 501 pages reports how many pages were checked; text drawn beyond the limit is still read',async ()=>{
  const early = 'ghp_'+'E'.repeat(36);
  const pages = Array.from({length:501},(_,i)=>'Register of supplier invoices, page '+(i+1));
  pages[499] = 'Supplier access key '+early;
  pages[500] = 'Warehouse access key '+token;
  const result = await extractDocument(pdfPages(pages),signal());
  assert.ok('text' in result,'the long PDF should be parsed');
  assert.ok(result.text.includes(early),'the last page within the limit is included');
  assert.ok(result.text.includes(token),'the text operators of the remaining page are still read');
  assert.equal(result.truncated,true);
  assert.deepEqual(result.pages,{checked:500,total:501});
});

const officeDocument = (name:string,data:Buffer) => zip([
  {name:'[Content_Types].xml',data:contentTypes},
  {name:'word/document.xml',data:'<w:document><w:p><w:t>Сверка поставщика</w:t></w:p></w:document>'},
  {name:'word/embeddings/'+name,data},
]);

test('GE1 an embedded Excel workbook is checked through its Office container',async ()=>{
  const workbook = zip([{name:'[Content_Types].xml',data:contentTypes},
    {name:'xl/sharedStrings.xml',data:'<sst><si><t>Ключ поставщика</t></si><si><t>'+token+'</t></si></sst>'}]);
  const result = await extractDocument(officeDocument('Поставщики.xlsx',workbook),signal());
  assert.ok('text' in result);
  assert.ok(result.text.includes('Сверка поставщика'));
  assert.ok(result.text.includes(token),'the contents of the embedded workbook are included');
  assert.equal(result.gap,undefined);
});

test('GE1 embedded documents beyond the depth limit leave an explicit scan gap; embedded objects are read by their bytes',async ()=>{
  let nested = pdf('Supplier key: '+token);
  for (let depth=0;depth<6;depth++) nested = officeDocument('Obligation '+depth+'.docx',nested);
  const result = await extractDocument(nested,signal());
  assert.ok('text' in result);
  assert.ok(result.text.includes('Сверка поставщика'),'the Office document itself is still checked');
  assert.equal(result.gap,'embeddedDocument');
  const object = await extractDocument(officeDocument('oleObject1.bin',Buffer.from('Embedded spreadsheet with '+token)),signal());
  assert.ok('text' in object && object.text.includes(token),'readable text of an embedded object is checked');
  assert.equal(object.gap,undefined);
});

for (const [format,prefix,encoding] of [
  ['PDF',Buffer.from('%PDF-\n'),'utf8'],
  ['PDF with a version line',Buffer.from('%PDF-1.7\n'),'utf8'],
  ['PDF with CR and a UTF-16 BOM',Buffer.concat([Buffer.from('%PDF-1.7\r'),Buffer.from([0xff,0xfe])]),'utf16le'],
  ['PNG',Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),'utf8'],
] as const) test('GE3 a textual secret is scanned despite a '+format+' signature prefix',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Отчёт отдела снабжения'}),201);
  const file = Buffer.concat([prefix,Buffer.from('\n# Временный ключ доступа\nGITHUB_TOKEN='+token+'\n',encoding)]);
  const {id} = await uploadAttachment(f,issue.key,'настройки.txt',file);
  await waitForScan(f,id);
  await queue.drain();
  const [alert] = (await alertsOf(f,'dlp')).filter(alert=>alert.issueId===issue.id);
  assert.deepEqual(alert?.evidence.classifications,['accessToken']);
});

test('4 image recognition is opt-in, has a daily project quota and is marked when the service is absent',async t=>{
  const requests:Buffer[] = [];
  const service = createServer((req,res)=>{
    const chunks:Buffer[] = [];
    req.on('data',(chunk:Buffer)=>chunks.push(chunk));
    req.on('end',()=>{
      requests.push(Buffer.concat(chunks));
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'Снимок экрана: токен '+token}));
    });
  });
  await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>service.close(()=>resolve())));
  withWebhookEnv(t,{SECURITY_DETECT_OCR_URL:'http://127.0.0.1:'+(service.address() as AddressInfo).port});
  const f = await issueFixture(t);
  await securityAdmin(f);
  const queue = await manualScanQueue(f);
  const image = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.alloc(128,1)]);
  const scan = async (title:string) => {
    const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
    const {id} = await uploadAttachment(f,issue.key,'снимок.png',image,'image/png');
    await waitForScan(f,id);
    await queue.drain();
    const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null;labels:string[]}>(
      'SELECT status,reason,labels FROM security_detect_attachment_scans WHERE attachment_id=$1',[id]);
    return row;
  };
  assert.deepEqual(await scan('Без распознавания'),{status:'unscanned',reason:'ocrUnavailable',labels:[]});
  assert.equal(requests.length,0,'recognition is off by default');
  await detectionSettings(f,{ocrEnabled:true,ocrDailyLimit:1});
  assert.deepEqual(await scan('С распознаванием'),{status:'scanned',reason:null,labels:['accessToken']});
  assert.deepEqual(await scan('Сверх квоты'),{status:'unscanned',reason:'ocrQuota',labels:[]});
  assert.equal(requests.length,1);
  await detectionSettings(f,{ocrDailyLimit:10});
  process.env.SECURITY_DETECT_OCR_URL = 'http://127.0.0.1:9';
  assert.deepEqual(await scan('Сервис недоступен'),{status:'unscanned',reason:'ocrUnavailable',labels:[]});
  const capabilities = await response<{ocr:boolean;geoip:boolean}>(await f.request(f.admin,'/admin/security-detect/capabilities'),200);
  assert.equal(capabilities.ocr,true);
});

function probe(host:string,port:number) {
  return new Promise<{connected:boolean;error?:string}>((resolve,reject)=>{
    const call = request({socketPath:process.env.SECURITY_DETECT_EXTRACT_SOCKET,path:'/probe-network',method:'POST'},reply=>{
      const chunks:Buffer[] = [];
      reply.on('data',(chunk:Buffer)=>chunks.push(chunk));
      reply.on('end',()=>resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as {connected:boolean;error?:string}));
    });
    call.on('error',reject);
    call.end(JSON.stringify({host,port}));
  });
}

test('2 the document parser runs without a network: a connection the API can make fails from inside it',async ()=>{
  const database = new URL(process.env.DATABASE_URL!);
  const reachable = await new Promise<boolean>(resolve=>{
    const socket = connect({host:database.hostname,port:Number(database.port || 5432)},()=>{ socket.destroy(); resolve(true); });
    socket.on('error',()=>resolve(false));
  });
  assert.equal(reachable,true,'the database is reachable from the API side');
  const fromParser = await probe(database.hostname,Number(database.port || 5432));
  assert.equal(fromParser.connected,false);
  assert.ok(fromParser.error,'the parser reports why it could not connect');
  assert.equal((await probe('1.1.1.1',443)).connected,false);
});
