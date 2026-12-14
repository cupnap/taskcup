import {saveEvidenceScreenshot} from './screenshots';
import {lookup} from 'node:dns/promises';
import {hostname} from 'node:os';
import {expect,signInOwner,test} from './fixtures';

test('the web proxy admits an allowed address and returns a localized 403 document to a second peer',
  {tag:'@fixture:policy-peer'},async ({page:owner,browser,baseURL})=>{
  const request=owner.request;
  const headers=await signInOwner(request,baseURL!);
  const current=await (await request.get('/api/admin/policies')).json();
  const {address}=await lookup(hostname(),{family:4});
  try {
    expect((await request.put('/api/admin/policies',{headers,data:{...current,ipAllowlist:[address]}})).status()).toBe(200);
    const admitted=await owner.goto('/projects');
    expect(admitted!.status()).toBe(200);
    await expect(owner.getByRole('heading',{name:'Проекты',exact:true})).toBeVisible();
    const entry = await owner.locator('script[type=module][src^="/assets/"], script[type=module][src="/src/main.tsx"]').getAttribute('src');
    expect(entry).toBeTruthy();
    const policy = admitted!.headers()['content-security-policy'];
    expect(policy).toContain("script-src 'self'");
    if (entry!.startsWith('/assets/')) expect(policy).not.toContain('sha256-');
    for (const locale of ['ru-RU','en-US']) {
      const ctx=await browser.newContext({locale,proxy:{server:'http://policy-peer:3100'},extraHTTPHeaders:{'X-Forwarded-For':address}});
      try {
        const page=await ctx.newPage();
        for (const colorScheme of ['light','dark'] as const) {
          await page.emulateMedia({colorScheme});
          for (const width of [1440,390]) {
            await page.setViewportSize({width,height:width===390?844:960});
            const result=await page.goto(baseURL+'/projects?from=private');
            expect(result!.status()).toBe(403);
            expect(result!.headers()['content-type']).toContain('text/html');
            expect(result!.headers()['content-security-policy']).toContain("frame-ancestors 'self'");
            expect(result!.headers()['x-content-type-options']).toBe('nosniff');
            expect(result!.headers()['cache-control']).toBe('no-store');
            await expect(page.getByRole('heading',{name:locale==='ru-RU'?'Доступ из этой сети закрыт':'Access from this network is blocked'})).toBeVisible();
            await expect(page.locator('html')).toHaveAttribute('lang',locale.slice(0,2));
            await expect(page.locator('body')).not.toContainText('private');
            expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
            if (locale==='ru-RU') await saveEvidenceScreenshot(page, 'policies-network-denial-ru-'+String(width)+'-'+colorScheme+'.png', {
              animations:'disabled'
            });
          }
        }
        const asset=await page.evaluate(async(path)=>{
          const response=await fetch(path,{headers:{accept:'text/javascript'}});
          return {status:response.status,type:response.headers.get('content-type')};
        }, entry!);
        expect(asset.status).toBe(403);
        expect(asset.type).toContain('application/json');
        const deniedApi=await page.goto(baseURL+'/api/profile');
        expect(deniedApi!.status()).toBe(403);
        expect(await deniedApi!.json()).toMatchObject({error:{code:'FORBIDDEN'}});
      } finally { await ctx.close(); }
    }
  } finally {
    const {version}=await (await request.get('/api/admin/policies')).json();
    expect((await request.put('/api/admin/policies',{headers,data:{...current,version}})).status()).toBe(200);
  }
});
