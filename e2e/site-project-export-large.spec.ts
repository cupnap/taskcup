import { randomBytes } from 'node:crypto';
import { mkdtemp, open, readFile, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type APIRequestContext, type BrowserContext, type Request } from '@playwright/test';
import { projectKey, signInOwner, test, expect } from './fixtures';
import { projectExportChromiumArgs } from './project-export-proxy';
import { watchExportMemory } from './project-export-memory';

const mib = 1024 ** 2;
const launch = {channel:'chromium',args:projectExportChromiumArgs};
const workerScope = '/project-archive-download/';

async function seed(request:APIRequestContext,headers:Record<string,string>) {
  const project = await request.post('/api/projects',{
    headers,data:{key:projectKey('FREIGHT'),name:'Архив накладных с вложениями'},
  });
  expect(project.status()).toBe(201);
  const {id,key} = await project.json() as {id:string;key:string};
  const buffer = randomBytes(24*mib);
  let issue = '';
  for (let index=0;index<44;index++) {
    if (index%4===0) {
      const created = await request.post('/api/projects/'+id+'/issues',{
        headers,data:{title:'Опись поставки '+(index+1)},
      });
      expect(created.status()).toBe(201);
      issue = (await created.json() as {key:string}).key;
    }
    const saved = await request.post('/api/issues/'+issue+'/attachments',{
      headers,multipart:{file:{name:'акт-поставки-'+(index+1)+'.bin',mimeType:'application/octet-stream',buffer}},
    });
    expect(saved.status(),saved.ok()?undefined:await saved.text()).toBe(201);
    expect(await saved.json()).toMatchObject({size:buffer.length});
    await saved.dispose();
  }
  return {id,key};
}

async function download(context:BrowserContext,{id,key}:{id:string;key:string}) {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto('/projects/'+id+'/settings/site-export');
  // Both profiles must exercise the worker, even if a busy CI host needs
  // longer than the UI's first-visit deadline to install it.
  await page.evaluate(async scope=>{ await navigator.serviceWorker.register(scope+'worker.js',{scope}); },workerScope);
  await expect.poll(()=>page.evaluate(async scope=>(await navigator.serviceWorker.getRegistration(scope))?.active?.state,workerScope),
    {timeout:60_000}).toBe('activated');
  const start = page.getByRole('button',{name:/^(Скачать проект|Download project)$/});
  let streamed = false;
  const onRequest = (request:Request)=>{
    if (request.serviceWorker() && request.url().endsWith('/archive?mode=project&stream=true')) streamed = true;
  };
  context.on('request',onRequest);
  const pending = page.waitForEvent('download',{timeout:10*60_000});
  await start.press('Enter');
  const saved = await pending;
  expect(saved.suggestedFilename()).toBe('taskcup-'+key+'-project.ndjson');
  expect(new URL(saved.url()).pathname).toMatch(/^\/project-archive-download\/[a-f0-9-]+$/);
  const failure = await saved.failure();
  context.off('request',onRequest);
  expect(failure,failure ? await readFile('/sys/fs/cgroup/memory.events','utf8') : undefined).toBeNull();
  expect(streamed).toBe(true);
  const file = await open(await saved.path(),'r');
  try {
    const {size} = await file.stat();
    expect(size).toBeGreaterThan(1024*mib*4/3);
    const tail = Buffer.alloc(4096);
    await file.read(tail,0,tail.length,size-tail.length);
    expect(JSON.parse(tail.toString().trimEnd().split('\n').at(-1)!)).toMatchObject({end:true});
  } finally { await file.close(); await saved.delete(); }
  await expect(start).toHaveAttribute('aria-disabled','false');
  await expect(start).toBeVisible();
  console.log('verified archive via worker:',key);
}

test.skip(process.env.TASKCUP_LARGE_EXPORT_TEST!=='1','Requires a browser container capped at 768 MiB and 40 GB free');
test.use({trace:'off'});
test('downloads an archive over 1 GiB five times in each Chromium profile at 768 MiB',async ({baseURL,playwright})=>{
  test.setTimeout(35*60_000);
  expect(Number(await readFile('/sys/fs/cgroup/memory.max','utf8'))).toBe(768*mib);
  expect(Number(await readFile('/sys/fs/cgroup/memory.swap.max','utf8'))).toBe(0);
  const oomEvents = async () => (await readFile('/sys/fs/cgroup/memory.events','utf8')).match(/^oom(?:_kill)? \d+/gm);
  const initialEvents = await oomEvents();
  const disk = await statfs('/work');
  expect(disk.bavail*disk.bsize).toBeGreaterThanOrEqual(40_000_000_000);
  const request = await playwright.request.newContext({baseURL});
  const profile = await mkdtemp(join(tmpdir(),'taskcup-export-browser-'));
  try {
    const headers = await signInOwner(request,baseURL!);
    const project = await test.step('seed attachments',()=>seed(request,headers));
    const storageState = await request.storageState();
    for (let attempt=1;attempt<=5;attempt++) {
      const browser = await chromium.launch(launch);
      try {
        const context = await browser.newContext({baseURL,storageState});
        const label = 'non-persistent '+attempt+'/5';
        await test.step(label,()=>watchExportMemory(label,()=>download(context,project)));
      } finally { await browser.close(); }
      const persistent = await chromium.launchPersistentContext(profile,{baseURL,acceptDownloads:true,...launch});
      try {
        await persistent.addCookies(storageState.cookies);
        const label = 'persistent '+attempt+'/5';
        await test.step(label,()=>watchExportMemory(label,()=>download(persistent,project)));
      } finally { await persistent.close(); }
      expect(await oomEvents()).toEqual(initialEvents);
    }
  } finally {
    await request.dispose();
    await rm(profile,{recursive:true,force:true});
  }
});
