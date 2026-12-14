import assert from 'node:assert/strict';
import {createHmac,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
import {test} from 'node:test';
import {chromium,expect} from '@playwright/test';
import {RecordingStore} from '../src/recording.ts';
import {createLoomService} from '../src/service.ts';

async function listen(server:Server) {
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}
const close=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
const video={id:'00000000000040008000000000000001',title:'Приёмка склада',width:1920,height:1080,
  sharedUrl:'https://www.loom.com/share/00000000000040008000000000000001',
  embedUrl:'https://www.loom.com/embed/00000000000040008000000000000001',providerUrl:'https://www.loom.com'};

test('Loom sandbox recorder inserts a recording on desktop and mobile in the selected language',async t=>{
  const evidence=process.env.EVIDENCE_DIR;
  assert.ok(evidence);
  const store=new RecordingStore(':memory:',randomBytes(32));
  t.after(()=>store.close());
  const installationId=randomUUID(),projectId=randomUUID(),issueId=randomUUID(),actorId=randomUUID();
  const secret=randomBytes(32).toString('base64url');
  store.install(installationId,secret);
  function ticket(operation:string) {
    const stamp=Math.floor(Date.now()/1000);
    const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const raw=encode({alg:'HS256',typ:'JWT'})+'.'+encode({iss:'taskcup',aud:'loom',kind:'bridge',slot:'issue.panel',
      sub:actorId,installationId,issueId,projectId,operation,permissions:['issue.comment'],iat:stamp,exp:stamp+30});
    return raw+'.'+createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','taskcup/plugins/v1/context',32))).update(raw).digest('base64url');
  }
  let plugin='';
  const host=createServer((req,res)=>{
    const theme=req.url?.includes('theme=dark')?'dark':'light';
    const language=new URL(req.url!, 'http://localhost').searchParams.get('lang') ?? 'en';
    const preview=req.url?.startsWith('/preview');
    const bg=theme==='dark'?'#1c2227':'#fff';
    const ink=theme==='dark'?'#edf1f3':'#182029';
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{margin:12px;background:${bg};color:${ink};font:14px system-ui}main{max-width:680px;margin:auto}
      iframe{width:100%;border:0;display:block}a{color:${theme==='dark'?'#a5e1ce':'#145b49'}}</style>
      <main><h1>${preview?'Запись разговора с поставщиком':'Записи Loom'}</h1>
      <iframe title="Loom" sandbox="allow-scripts allow-forms allow-popups" src="${plugin}/${preview?'preview':'panel'}"></iframe>
      <a id="outside" hidden target="_blank" rel="noopener noreferrer"></a></main>
      <script>const f=document.querySelector('iframe');
      addEventListener('message',event=>{
        if(event.source!==f.contentWindow)return;
        const msg=event.data; let data;
        if(msg.type==='context') data={issueKey:'SHIP-2',projectId:'${projectId}',language:'${language}',theme:'${theme}'
          ${preview?',launch:'+JSON.stringify(video.sharedUrl):''}};
        if(msg.type==='remote') data={url:'${plugin}/bridge/'+msg.operation,
          token:msg.operation==='record.start'?'${ticket('record.start')}':'${ticket('record.status')}'};
        if(msg.type==='resize') f.height=String(msg.height);
        if(msg.type==='external') {const a=document.querySelector('#outside');a.href='${plugin}'+msg.path;a.textContent=msg.label;a.hidden=false;}
        if(msg.type==='request'&&msg.method==='POST') document.body.dataset.inserted=msg.body.body;
        f.contentWindow.postMessage({id:msg.id,type:'response',ok:true,data},'*');
      });</script>`);
  });
  const taskcupOrigin=await listen(host);
  t.after(()=>close(host));
  const config={origin:'',appId:'local-sdk',verifyInstall:async()=>false,async asset(name:string) {
    if (!name.endsWith('.js')) return readFile(new URL('../web/'+name,import.meta.url));
    const code=(await readFile(new URL('../src/'+name.replace(/\.js$/,'.ts'),import.meta.url),'utf8'))
      .replace('./recording-url.ts','/assets/panel-link.js')
      .replace('./copy.ts','/fixture/loom-copy.js')
      .replace('../../../packages/shared/src/modules/localization/locale-tags.ts','/fixture/locale-tags.js')
      .replace('@loomhq/record-sdk/is-supported','/fixture/support.js').replace('@loomhq/record-sdk','/fixture/sdk.js');
    return stripTypeScriptTypes(code);
  }};
  const sidecar=createLoomService(store,config);
  plugin=await listen(sidecar);
  config.origin=plugin;
  t.after(()=>close(sidecar));
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  for (const width of [1440,390]) for (const theme of ['light','dark']) for (const [language, prepare, target, open, record, done, insert, preview] of [
    ['ru','Подготовить запись','Куда добавить запись','Открыть запись','Записать','Запись подготовлена.','Добавить запись','Запись Loom'],
    ['en','Prepare recorder','Add the recording to','Open recorder','Record','The recording is ready.','Add recording','Loom recording'],
    ['es','Preparar la grabación','Añadir la grabación a','Abrir la grabadora','Grabar','La grabación está lista.','Añadir grabación','Grabación de Loom'],
  ] as const) {
    const context=await browser.newContext({viewport:{width,height:850},colorScheme:theme as 'light'|'dark'});
    await context.route('https://www.loom.com/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',
      body:'<main style="color:#182029;background:#e5f1eb;display:grid;place-items:center;height:90vh;font:14px system-ui">Предпросмотр · Приёмка склада</main>',
    }));
    await context.route('**/assets/panel-link.js',async route=>route.fulfill({contentType:'text/javascript',
      headers:{'Access-Control-Allow-Origin':'null'},body:stripTypeScriptTypes(await readFile(new URL('../src/recording-url.ts',import.meta.url),'utf8')),
    }));
    for (const [asset, file] of [
      ['loom-copy.js', '../src/copy.ts'],
      ['locale-tags.js', '../../../packages/shared/src/modules/localization/locale-tags.ts'],
    ] as const) {
      await context.route('**/fixture/'+asset,async route=>route.fulfill({contentType:'text/javascript',
        headers:{'Access-Control-Allow-Origin':'null'},
        body:stripTypeScriptTypes((await readFile(new URL(file,import.meta.url),'utf8'))
          .replace('../../../packages/shared/src/modules/localization/locale-tags.ts','/fixture/locale-tags.js')),
      }));
    }
    await context.route('**/fixture/support.js',route=>route.fulfill({contentType:'text/javascript',body:'export const isSupported=async()=>({supported:true})'}));
    await context.route('**/fixture/sdk.js',route=>route.fulfill({contentType:'text/javascript',body:
      `export const createInstance=async()=>({status:()=>({success:true}),teardown:()=>{},configureButton:({element})=>({
        on:(event,handler)=>element.addEventListener('click',()=>handler(${JSON.stringify(video)}))})});`}));
    const page=await context.newPage();
    await page.goto(taskcupOrigin+'/?theme='+theme+'&lang='+language);
    const panel=page.frameLocator('iframe[title="Loom"]');
    await expect(panel.getByRole('button',{name:prepare})).toBeEnabled();
    await panel.getByLabel(target).selectOption('comment');
    await panel.getByRole('button',{name:prepare}).press('Enter');
    const external=page.getByRole('link',{name:open});
    await expect(external).toBeVisible();
    await page.screenshot({path:join(evidence,`loom-panel-${language}-${width}-${theme}.png`)});
    const [recorder]=await Promise.all([context.waitForEvent('page'),external.click()]);
    await expect(recorder.getByRole('button',{name:record})).toBeEnabled();
    await recorder.screenshot({path:join(evidence,`loom-recorder-${language}-${width}-${theme}.png`)});
    await recorder.getByRole('button',{name:record}).click();
    await expect(recorder.getByText(done,{exact:false})).toBeVisible();
    await panel.getByRole('button',{name:insert}).click({timeout:15000});
    await expect(page.locator('body')).toHaveAttribute('data-inserted',video.sharedUrl);
    await page.goto(taskcupOrigin+'/preview?theme='+theme+'&lang='+language);
    await expect(panel.frameLocator('iframe[title="'+preview+'"]').getByText('Предпросмотр · Приёмка склада')).toBeVisible();
    assert.equal(await panel.locator('body').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    await page.screenshot({path:join(evidence,`loom-preview-${language}-${width}-${theme}.png`)});
    await context.close();
  }
});
