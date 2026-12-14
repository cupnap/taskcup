import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {join} from 'node:path';
import {test} from 'node:test';
import {chromium,expect} from '@playwright/test';
import {signingKey} from '../../../examples/plugins/issue-comments/context.ts';
import {designFromUrl} from '../src/design.ts';
import {figmaServer} from '../src/http.ts';
import {FigmaIntegration} from '../src/integration.ts';
import {panelAssets} from '../src/panel-assets.ts';
import {FigmaStore} from '../src/store.ts';

async function listen(server:Server) {
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}

test('Figma sandbox preserves the status and keyboard linking on desktop and mobile',async t=>{
  const evidence=process.env.EVIDENCE_DIR;
  assert.ok(evidence,'Set EVIDENCE_DIR to an external artifact directory');
  await mkdir(evidence,{recursive:true});
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const install=randomUUID(),project=randomUUID(),issue=randomUUID(),link=randomUUID(),user=randomUUID();
  const sharedSecret=randomBytes(32).toString('base64url');
  const store=new FigmaStore(':memory:',randomBytes(32));
  t.after(()=>store.close());
  store.lifecycle({id:randomUUID(),installationId:install,event:'installed',apiToken:'trk_'+randomBytes(32).toString('base64url')},sharedSecret);
  const design=designFromUrl('https://www.figma.com/design/FixtureDesignKey000001?node-id=43-2')!;
  const launch=designFromUrl('https://www.figma.com/design/FixtureDesignKey000002?node-id=19-11')!;
  store.observe(install,link,issue,'SHIP-27',project,design,Date.now()-60000);
  store.updated({kind:'status',fileKey:design.fileKey,nodeId:design.nodeId!,status:'READY_FOR_DEV',time:Date.now()},Date.now());
  store.updated({kind:'file',fileKey:design.fileKey,deleted:false,time:Date.now()},Date.now());
  let pluginOrigin='';
  function ticket() {
    const now=Math.floor(Date.now()/1000);
    const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned=encode({alg:'HS256'})+'.'+encode({iss:'taskcup',aud:'figma',sub:user,iat:now,exp:now+30,
      installationId:install,projectId:project,issueId:issue,kind:'bridge',operation:'designs.state',slot:'issue.designs'});
    return unsigned+'.'+createHmac('sha256',signingKey(sharedSecret,'context')).update(unsigned).digest('base64url');
  }
  const links=[{id:link,kind:'design',display:'embed',url:design.url,title:'Приёмка складов'}];
  const host=createServer((req,res)=>{
    const theme=req.url?.includes('dark')?'dark':'light';
    const language=new URL(req.url!, 'http://localhost').searchParams.get('lang') ?? 'en';
    const background=theme==='dark'?'#1c2227':'#fff';
    const text=theme==='dark'?'#edf1f3':'#182029';
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{font:14px/1.45 system-ui;margin:16px;background:${background};color:${text}}
      main{max-width:760px;margin:0 auto}h1{font-size:16px}iframe{border:0;width:100%}</style>
      <main><h1>Макеты Figma</h1><iframe title="Макеты Figma" sandbox="allow-scripts allow-forms allow-popups" credentialless
        src="${pluginOrigin}/issue.html"></iframe></main>
      <script>
        const panel=document.querySelector('iframe');
        const links=${JSON.stringify(links)};
        window.addEventListener('message',event=>{
          if(event.source!==panel.contentWindow)return;
          const msg=event.data;
          let data;
          if(msg.type==='context') data={issueKey:'SHIP-27',language:'${language}',theme:'${theme}',launch:${JSON.stringify(launch.url)}};
          if(msg.type==='remote') data={url:'${pluginOrigin}/bridge/designs.state',token:'${ticket()}'};
          if(msg.type==='resize') panel.height=String(msg.height);
          if(msg.type==='request' && msg.path==='/issues/SHIP-27') data={actions:['links.issue.manage','link.manage']};
          if(msg.type==='request' && msg.method==='POST') {
            links.push({id:'new',...msg.body});
            document.body.dataset.linked=msg.body.kind==='design'&&msg.body.display==='embed'?msg.body.url:'';
          }
          if(msg.type==='request' && msg.method==='GET' && msg.path.includes('external-links')) data={items:links,nextCursor:null};
          panel.contentWindow.postMessage({id:msg.id,type:'response',ok:true,data},'*');
        });
      </script>`);
  });
  const hostOrigin=await listen(host);
  t.after(()=>new Promise<void>(resolve=>host.close(()=>resolve())));
  const integration=new FigmaIntegration(store,async ()=>({status:404,body:null}),'','unused passcode');
  const assets=new Map();
  const remote=figmaServer(integration,assets);
  pluginOrigin=await listen(remote);
  t.after(()=>new Promise<void>(resolve=>remote.close(()=>resolve())));
  for (const [path,asset] of panelAssets(pluginOrigin)) assets.set(path,asset);
  for (const [language, inputLabel, changedStatus, open] of [
    ['ru','Ссылка на макет Figma','Готов к разработке · Файл изменён после связывания','Открыть в Figma'],
    ['en','Figma design URL','Ready for dev · File changed since linking','Open in Figma'],
    ['es','URL del diseño de Figma','Listo para desarrollo · El archivo cambió después de vincularlo','Abrir en Figma'],
  ]) {
    for (const width of [1440,390]) for (const theme of ['light','dark']) {
      const page=await browser.newPage({viewport:{width,height:860}});
      await page.goto(hostOrigin+'/?theme='+theme+'&lang='+language);
      const panel=page.frameLocator('iframe[title="Макеты Figma"]');
      const input=panel.getByLabel(inputLabel!);
      await expect(input).toHaveValue(launch.url);
      await expect(panel.getByText(changedStatus!)).toBeVisible();
      await page.screenshot({path:join(evidence,`figma-${language}-${width}-${theme}.png`)});
      await input.focus();
      await input.press('Enter');
      await expect(page.locator('body')).toHaveAttribute('data-linked',launch.url);
      await expect(panel.getByRole('link',{name:open+' · Figma',exact:true})).toBeVisible();
      assert.equal(await panel.locator('body').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      await page.close();
    }
  }
});
