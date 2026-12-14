import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pluginPerfFixture } from '../apps/api/test/plugins-browser-fixture';
import { expect, projectKey, signIn, test } from './fixtures';

const rounds=7;
const samples=12;
const median=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]!;
const measurePerformance=process.env.E2E_MEASURE_PERF!=='0';

test.use({trace:'off'});
test(measurePerformance
  ? 'three installed issue panels add at most 50 ms to an interactive host under stale and fresh statistics'
  : 'the issue host stays interactive with three panels enabled and with the panels disabled',
  {tag:'@fixture:plugin-db'},async({page,baseURL,administrator})=>{
  test.setTimeout(480000);
  const headers=await signIn(page.request,administrator,baseURL!);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('PF'),name:'Диспетчерская служба'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json();
  const issue=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Запросить машины на утреннюю смену'}});
  expect(issue.status()).toBe(201);
  const {key}=await issue.json();
  const path='/browse/'+key;
  const dir=join(process.cwd(),'examples/plugins/issue-panel');
  const asset=await readFile(join(dir,'panel.zip'));
  const sample=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  const installations=['route-board','crew-roster','delivery-plan'];
  // Every lifecycle change is asynchronous: a measurement starts only after the operation is done.
  const completed=async(accepted:Awaited<ReturnType<typeof page.request.post>>)=>{
    expect(accepted.status()).toBe(202);
    const op=await accepted.json() as {id:string};
    await expect.poll(async()=>(await (await page.request.get('/api/admin/plugins/operations/'+op.id)).json()).status).toBe('done');
  };
  for (const name of installations) {
    const upload=await page.request.post('/api/admin/plugins/archives',{headers,multipart:{
      file:{name:'panel.zip',mimeType:'application/zip',buffer:asset},
    }});
    expect(upload.status()).toBe(201);
    const {archiveId}=await upload.json();
    await completed(await page.request.post('/api/admin/plugins',{headers,data:{manifest:{...sample,key:name},archiveId,consent:true,projectId:id}}));
  }
  const db=measurePerformance ? await pluginPerfFixture(id) : undefined;
  try {
    await page.addInitScript((measurePerformance)=>{
      if (window!==window.top || !location.pathname.startsWith('/browse/')) return;
      let clicked=false;
      const observer=new MutationObserver(()=>{
        if (document.querySelector('dialog.issue-dialog[open]')) {
          if (measurePerformance) performance.mark('issue-host-interactive');
          observer.disconnect();
        } else if (!clicked) {
          const button=document.querySelector<HTMLButtonElement>('.issue-controls .issue-danger');
          if (button) {clicked=true; button.click();}
        }
      });
      observer.observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['open']});
    },measurePerformance);
    const openHost=async()=>{
      await page.goto(path,{waitUntil:'commit'});
      await expect(page.locator('dialog.issue-dialog[open]')).toBeVisible();
    };
    const measure=async()=>{
      await page.goto(path,{waitUntil:'commit'});
      await page.waitForFunction(()=>performance.getEntriesByName('issue-host-interactive').length===1,undefined,{timeout:10_000});
      return page.evaluate(()=>performance.getEntriesByName('issue-host-interactive')[0]!.startTime);
    };
    let active=true;
    // The host with the panels enabled or disabled: the first navigation warms the page and checks the panels,
    // then each warm navigation is one sample of the host's time to interactive.
    const host=async(enabled:boolean,count:number)=>{
      if (active!==enabled) {
        for (const name of installations)
          await completed(await page.request.patch('/api/admin/plugins/'+name,{headers,data:{enabled}}));
        active=enabled;
      }
      if (measurePerformance) await measure();
      else await openHost();
      const frames=page.locator('article.issue-card iframe');
      if (enabled) {
        await expect(frames).toHaveCount(3);
        for (const frame of await frames.all())
          await expect(frame.contentFrame().frameLocator('iframe').locator('#key')).toHaveText(key);
      } else await expect(frames).toHaveCount(0);
      const times:number[]=[];
      for (let i=0;i<count;i++) times.push(await measure());
      return times;
    };
    if (!db) {
      await host(true,0);
      await host(false,0);
      return;
    }
    for (const stats of ['stale','fresh']) {
      if (stats==='fresh') await db.query('ANALYZE issues');
      const differences:number[]=[];
      // Each round brackets one scenario with halves of the other (ABA, then BAB), so a drift of the shared
      // machine within the round reaches both medians alike.
      for (let round=0;round<rounds;round++) {
        const outer=round%2===1;
        const before=await host(outer,samples/2),inner=await host(!outer,samples),after=await host(outer,samples/2);
        const baseline=median(outer?inner:[...before,...after]),three=median(outer?[...before,...after]:inner);
        differences.push(three-baseline);
        console.log('plugin-host-tti',JSON.stringify({stats,round:round+1,baseline,three,difference:three-baseline}));
      }
      console.log('plugin-host-tti-median',JSON.stringify({stats,difference:median(differences)}));
      expect(median(differences)).toBeLessThanOrEqual(50);
    }
  } finally {
    if (db) {
      await db.query('ALTER TABLE issues RESET (autovacuum_enabled)');
      await db.end();
    }
    for (const name of installations)
      await page.request.delete('/api/admin/plugins/'+name,{headers,data:{confirm:true}});
  }
});
