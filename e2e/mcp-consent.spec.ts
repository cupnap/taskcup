import {createHash,randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {expect,signInOwner,test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({trace:'off'});

test('MCP consent heads the request with the return host before and after administrator review',async ({page,request,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  const appName='Диспетчер поставок — официальный клиент';
  const redirect='http://127.0.0.1:33717/taskcup-callback';
  const reg=await request.post('/api/oauth/register',{data:{
    client_name:appName,redirect_uris:[redirect],token_endpoint_auth_method:'none',scope:'read',
  }});
  expect(reg.status()).toBe(201);
  const client=(await reg.json() as {client_id:string}).client_id;
  const verifier=randomBytes(32).toString('base64url');
  const resource=new URL('/mcp',baseURL).href;
  const params=new URLSearchParams({client_id:client,redirect_uri:redirect,scope:'read',response_type:'code',
    resource,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
  try {
    await page.goto('/oauth/consent?'+params);
    const warning=page.getByText('Приложение не проверено администратором',{exact:true});
    await expect(warning).toBeVisible();
    const host=page.getByRole('heading',{level:1,name:'127.0.0.1:33717',exact:true});
    const application=page.getByText('«'+appName+'»',{exact:true});
    await expect(host.locator('bdi')).toHaveText('127.0.0.1:33717');
    await expect(application.locator('bdi')).toHaveText(appName);
    await expect(page.getByRole('heading',{name:appName,exact:true})).toHaveCount(0);
    await captureScreen(page,'mcp','consent');
    const allow=page.getByRole('button',{name:'Разрешить доступ'});
    await allow.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button',{name:'Отклонить'})).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(allow).toBeFocused();
    await page.goto('/admin/oauth?section=apps');
    const row=page.getByRole('article').filter({has:page.getByRole('heading',{name:appName})});
    await expect(row.getByText('Анонимная регистрация MCP',{exact:false})).toBeVisible();
    await row.getByRole('button',{name:'Одобрить',exact:true}).click();
    await expect(row.getByRole('button',{name:'Снять одобрение'})).toBeVisible();
    await captureScreen(page,'mcp','client-review');
    await page.goto('/oauth/consent?'+params);
    await expect(page.getByRole('button',{name:'Разрешить доступ'})).toBeVisible();
    await expect(warning).toHaveCount(0);
    await expect(host).toBeVisible();
    await expect(application).toBeVisible();
    await page.route(redirect+'**',route=>route.fulfill({body:'OK'}));
    await page.getByRole('button',{name:'Разрешить доступ'}).click();
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:33717\/taskcup-callback\?/);
    const token=await request.post('/api/oauth/token',{form:{grant_type:'authorization_code',client_id:client,
      code:new URL(page.url()).searchParams.get('code')!,redirect_uri:redirect,code_verifier:verifier,resource}});
    expect(token.status()).toBe(200);
    const {access_token}=await token.json() as {access_token:string};
    const name='getVisibleProjectsList';
    const version='2026-07-28';
    const read=await request.post('/mcp?tools=all',{headers:{authorization:'Bearer '+access_token,
      accept:'application/json, text/event-stream','mcp-protocol-version':version,'mcp-method':'tools/call','mcp-name':name},
      data:{jsonrpc:'2.0',method:'tools/call',id:1,params:{name,arguments:{},_meta:{
        'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{},
      }}}});
    expect(read.status()).toBe(200);
    expect((await read.json()).result.isError).not.toBe(true);
    await page.goto('/admin/audit');
    await expect(page.getByText('Через MCP · клиент '+appName,{exact:true})).toBeVisible();
    await captureScreen(page,'mcp','audit');
  } finally {
    await page.request.patch('/api/admin/oauth/clients/'+client,{headers,data:{enabled:false}});
  }
});

test('consent names the site that describes the application and warns about a local return address',async ({page,baseURL})=>{
  const headers=await signInOwner(page.request,baseURL!);
  const described='https://claude.ai/oauth/claude-code-client-metadata';
  const {Pool}=createRequire('/work/apps/api/package.json')('pg') as {Pool:new (options:{connectionString:string|undefined})=>{
    query<T>(text:string,values:unknown[]):Promise<{rows:T[]}>;end():Promise<void>;
  }};
  const db=new Pool({connectionString:process.env.DATABASE_URL});
  let client:string|undefined;
  try {
    const {rows:[row]}=await db.query<{id:string}>(`INSERT INTO oauth_clients(name,redirect_uris,domains,scopes,auth_method,dynamic_registration,
      metadata_url,metadata_refresh_at,metadata_valid_until) VALUES('Помощник кладовщика','{http://localhost/callback}','{claude.ai,localhost}',
      '{read,write,offline_access}','none',true,$1,now()+interval '1 hour',now()+interval '1 day') RETURNING id`,[described]);
    client=row!.id;
    const params=new URLSearchParams({client_id:described,redirect_uri:'http://localhost:51990/callback',scope:'read write offline_access',
      response_type:'code',resource:new URL('/mcp',baseURL).href,code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url')});
    await page.goto('/api/oauth/authorize?'+params);
    await expect(page.getByRole('heading',{level:1,name:'localhost:51990',exact:true})).toBeVisible();
    await expect(page.getByText('claude.ai',{exact:true})).toBeVisible();
    await expect(page.getByText('Ответ получит программа на вашем компьютере.',{exact:false})).toBeVisible();
    await captureScreen(page,'mcp','consent-document');
    await page.goto('/admin/oauth?section=apps');
    await expect(page.getByText(described,{exact:true})).toBeVisible();
    await page.request.patch('/api/admin/oauth/clients/'+client,{headers,data:{enabled:false}});
    await page.goto('/oauth/consent?'+params);
    await expect(page.getByRole('alert')).toContainText('описание приложения');
    await expect(page.getByRole('button',{name:'Разрешить доступ'})).toHaveCount(0);
    await captureScreen(page,'mcp','consent-document-blocked');
  } finally {
    if (client) await db.query('DELETE FROM oauth_clients WHERE id=$1',[client]);
    await db.end();
  }
});

test('the connection page copies the server address and opens Claude',async ({page,context,baseURL})=>{
  await signInOwner(page.request,baseURL!);
  await context.route('https://claude.ai/**',route=>route.fulfill({contentType:'text/html',body:'<textarea aria-label="URL"></textarea>'}));
  await page.goto('/profile/mcp');
  await captureScreen(page,'mcp','connect-claude');
  const opened=page.waitForEvent('popup');
  await page.getByRole('link',{name:'Скопировать адрес и открыть Claude'}).click();
  const claude=await opened;
  await expect(claude).toHaveURL('https://claude.ai/customize/connectors');
  await claude.getByLabel('URL').focus();
  await claude.keyboard.press('ControlOrMeta+V');
  await expect(claude.getByLabel('URL')).toHaveValue(new URL('/mcp',baseURL).href);
});
