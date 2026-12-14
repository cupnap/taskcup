import { createHash, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { chromium, type APIRequestContext, type Download, type Page } from '@playwright/test';
import { seedProjectExportBrowser } from '../apps/api/test/site-project-export-browser-fixture';
import type { User } from '../packages/shared/src';
import { expect, projectKey, signInOwner, test } from './fixtures';
import { projectExportChromiumArgs, projectExportProxy } from './project-export-proxy';

const launch = {channel:'chromium',args:projectExportChromiumArgs};
const replica = 'http://api-replica:3090';

async function project(request:APIRequestContext,headers:Record<string,string>) {
  const created = await request.post('/api/projects',{headers,data:{
    key:projectKey('FREIGHT'),name:'Накладные для проверки выгрузки',
  }});
  expect(created.status()).toBe(201);
  return await created.json() as {id:string;key:string};
}

async function seedSingleAttachment(request:APIRequestContext,headers:Record<string,string>,projectId:string) {
  const created = await request.post('/api/projects/'+projectId+'/issues',{headers,data:{title:'Сверить опись склада № 386'}});
  const {key} = await created.json() as {key:string};
  expect(created.status()).toBe(201);
  const buffer = randomBytes(24*1024**2);
  const attachment = await request.post('/api/issues/'+key+'/attachments',{headers,multipart:{
    file:{name:'акт передачи склада.bin',mimeType:'application/octet-stream',buffer},
  }});
  expect(attachment.status()).toBe(201);
  await attachment.dispose();
}

async function checkArchive(download:Download,key:string,minRecords:number,digest?:()=>string) {
  expect(download.suggestedFilename()).toBe('taskcup-'+key+'-project.ndjson');
  expect(await download.failure()).toBeNull();
  const file = await open(await download.path(),'r');
  try {
    const {size} = await file.stat();
    const tail = Buffer.alloc(Math.min(size,4096));
    await file.read(tail,0,tail.length,size-tail.length);
    const terminal = JSON.parse(tail.toString().trimEnd().split('\n').at(-1)!) as {end:boolean;records:number};
    expect(terminal).toMatchObject({end:true,records:expect.any(Number)});
    expect(terminal.records).toBeGreaterThanOrEqual(minRecords);
    if (digest) {
      const body = createHash('sha256');
      for await (const chunk of file.createReadStream({start:0,autoClose:false})) body.update(chunk);
      expect(body.digest('hex')).toBe(digest());
    }
  } finally { await file.close(); await download.delete(); }
}

const start = (page:Page)=>page.getByRole('button',{name:/^(Скачать проект|Download project)$/});
const retry = (page:Page)=>page.getByRole('button',{name:/^(Повторить выгрузку|Retry export)$/});

async function captureDownload(page:Page,button:ReturnType<Page['getByRole']>,key:string,minRecords:number,digest?:()=>string) {
  const pending = page.waitForEvent('download',{timeout:240_000});
  await button.press('Enter');
  await checkArchive(await pending,key,minRecords,digest);
  await expect(start(page)).toHaveAttribute('aria-disabled','false');
  await expect(page.getByRole('alert')).toHaveCount(0);
}

async function verifiedSupport(page:Page) {
  expect(await page.evaluate(()=>typeof navigator.serviceWorker)).toBe('object');
}

test.skip(process.env.TASKCUP_LARGE_EXPORT_TEST!=='1','Requires the isolated export replica fixture');
test.use({trace:'off'});

test('a live small archive delivered in one proxy write reaches the download manager',async ({baseURL,playwright})=>{
  const origin = baseURL!;
  const request = await playwright.request.newContext({baseURL});
  const proxy = await projectExportProxy(origin);
  proxy.mode('buffer-small');
  const browser = await chromium.launch({...launch,proxy:{server:proxy.server}});
  try {
    const headers = await signInOwner(request,origin);
    const {id,key} = await project(request,headers);
    const context = await browser.newContext({baseURL,storageState:await request.storageState()});
    const tabs = [await context.newPage(),await context.newPage()];
    for (const page of tabs) {
      await page.goto('/projects/'+id+'/settings/site-export');
      await verifiedSupport(page);
    }
    for (let index=0;index<8;index++) {
      const page = tabs[index%tabs.length]!;
      const saved = page.waitForEvent('download',{timeout:10_000}).catch(()=>undefined);
      await start(page).press('Enter');
      const download = await saved;
      expect(proxy.attempts[index]).toMatchObject({status:200,complete:true,disconnected:false});
      expect(download,'Chromium must accept the complete archive from the service worker').toBeDefined();
      await checkArchive(download!,key,1,()=>proxy.attempts[index]!.digest!);
      await expect(start(page)).toHaveAttribute('aria-disabled','false');
      await expect(page.getByRole('alert')).toHaveCount(0);
    }
  } finally { await browser.close(); await proxy.close(); await request.dispose(); }
});

test('export starts through the 75-second proxy on 200k linked issues and 40k comments',async ({baseURL,playwright})=>{
  test.setTimeout(20*60_000);
  const origin = baseURL!;
  const request = await playwright.request.newContext({baseURL});
  const proxy = await projectExportProxy(origin);
  const browser = await chromium.launch({...launch,proxy:{server:proxy.server}});
  try {
    const headers = await signInOwner(request,origin);
    const profile = await (await request.get('/api/profile')).json() as User;
    const {id,key} = await project(request,headers);
    await test.step('seed 200k issues, 40k comments and 50k links',()=>seedProjectExportBrowser(id,profile.id,process.env.PROJECT_EXPORT_TEST_DATABASE_URL!));
    const page = await browser.newPage({baseURL,storageState:await request.storageState()});
    await page.goto('/projects/'+id+'/settings/site-export');
    await verifiedSupport(page);
    await captureDownload(page,start(page),key,290_000);
    expect(proxy.attempts).toEqual([expect.objectContaining({status:200,complete:true})]);
  } finally { await browser.close(); await proxy.close(); await request.dispose(); }
});

test('a buffered proxy cutoff, tab close and replica restart leave no successful partial download',async ({baseURL,playwright})=>{
  test.setTimeout(180_000);
  const origin = baseURL!;
  const request = await playwright.request.newContext({baseURL});
  const proxy = await projectExportProxy(origin);
  const browser = await chromium.launch({...launch,proxy:{server:proxy.server}});
  try {
    const headers = await signInOwner(request,origin);
    const {id,key} = await project(request,headers);
    await seedSingleAttachment(request,headers,id);
    const context = await browser.newContext({baseURL,storageState:await request.storageState()});
    const path = '/projects/'+id+'/settings/site-export';
    const page = await context.newPage();
    await page.goto(path);
    await verifiedSupport(page);
    const alert = page.getByRole('alert');
    const interrupted = /Скачивание архива прервалось|The project export was interrupted/;
    const attempted:Download[] = [];
    page.on('download',download=>attempted.push(download));

    await test.step('the proxy receives the full archive, but the browser receives only 256 KiB',async ()=>{
      proxy.mode('buffer-and-cut');
      await start(page).press('Enter');
      await expect(alert).toContainText(interrupted);
      await expect(retry(page)).toBeFocused();
      expect(proxy.attempts[0]).toMatchObject({status:200,complete:true,disconnected:true});
      expect(proxy.attempts[0]!.bytes).toBeGreaterThan(32*1024**2);
      for (const partial of attempted) expect(await partial.failure()).toBeTruthy();
      proxy.mode('stream');
      await captureDownload(page,retry(page),key,3,()=>proxy.attempts[1]!.digest!);
      expect(proxy.attempts[1]!.target).not.toBe(proxy.attempts[0]!.target);
    });

    await test.step('closing the tab cancels its open upstream transfer',async ()=>{
      const closing = await context.newPage();
      await closing.goto(path);
      proxy.mode('hold');
      const partial = closing.waitForEvent('download');
      await start(closing).press('Enter');
      await partial;
      await expect.poll(()=>!!proxy.attempts[2]?.resume).toBe(true);
      await closing.close();
      await expect.poll(()=>proxy.attempts[2]?.disconnected).toBe(true);
      expect(proxy.attempts[2]).toMatchObject({status:200,complete:false});
    });

    await test.step('the API process is killed midstream, then a fresh request can use the restarted replica',async ()=>{
      const prior = attempted.length;
      proxy.mode('restart');
      const partial = page.waitForEvent('download');
      await start(page).press('Enter');
      await partial;
      await expect.poll(()=>!!proxy.attempts[3]?.resume).toBe(true);
      expect((await fetch(replica+'/restart',{method:'POST'})).status).toBe(204);
      proxy.attempts[3]!.resume!();
      await expect(alert).toContainText(interrupted);
      await expect(retry(page)).toBeFocused();
      expect(proxy.attempts[3]).toMatchObject({status:200,complete:false,disconnected:true});
      for (const download of attempted.slice(prior)) expect(await download.failure()).toBeTruthy();
      await expect.poll(async ()=>(await fetch('http://api-replica:3000/api/health').catch(()=>undefined))?.status,{timeout:30_000}).toBe(200);
      proxy.mode('stream');
      await captureDownload(page,retry(page),key,3);
      await captureDownload(page,start(page),key,3);
      expect(proxy.attempts[5]!.target).toBe(proxy.attempts[3]!.target);
    });
    expect(proxy.attempts.map(({status})=>status)).toEqual([200,200,200,200,200,200]);
    expect(await (await fetch(replica+'/archive-spool')).json()).toBe(0);

    await test.step('cancel from the download manager, then retry with a complete archive',async ()=>{
      proxy.mode('hold');
      const partial = page.waitForEvent('download');
      await start(page).press('Enter');
      const download = await partial;
      await expect.poll(()=>!!proxy.attempts[6]?.resume).toBe(true);
      await download.cancel();
      expect(await download.failure()).toBeTruthy();
      await expect.poll(()=>proxy.attempts[6]?.disconnected).toBe(true);
      await expect(alert).toContainText(interrupted);
      await expect(retry(page)).toBeFocused();
      proxy.mode('stream');
      await captureDownload(page,retry(page),key,3);
    });
  } finally { await browser.close(); await proxy.close(); await request.dispose(); }
});
