import type { ClusterNodeDiagnostics, ClusterStatus, ObservabilityHealth } from '../packages/shared/src';
import { expect, signIn, test } from './fixtures';
import { captureScreen } from './screen-audit';

const path = '/admin/cluster';
const apiPath = '/api' + path;
const operationalPath = '/admin/observability';
const stoppedId = '97f0764f-7674-4e2b-8e1e-64fa966d9bfd';
const waitingId = '718658bc-c8b9-4528-a276-768f5940e52d';
const standbyId = '05541239-f76e-4bb5-ad09-bc113509911e';

const diagnostics: ClusterNodeDiagnostics = {
  requests:12_540,serverErrors:3,inFlight:21,databaseLatencyMs:7.4,
  pools:[{name:'database',size:10,used:8,idle:2,waiting:4,capacity:10},
    {name:'tql',size:5,used:3,idle:2,waiting:0,capacity:5}],
  runtime:{uptimeSeconds:7350,eventLoopDelaySeconds:0.024,rssBytes:240_000_000,
    heapUsedBytes:92_000_000,heapLimitBytes:505_000_000,cpuUserSeconds:38,cpuSystemSeconds:6},
  jobs:[{name:'mail.incoming',state:'scheduled',nextRunAt:'2026-11-30T06:00:01Z',
    lastStartedAt:'2026-11-30T06:00:00Z',lastFinishedAt:'2026-11-30T06:00:00Z'},
    {name:'vcs.jobs',state:'running',nextRunAt:null,lastStartedAt:'2026-11-30T06:00:00Z',lastFinishedAt:null}],
};

test('cluster administration shows live readiness, handles a restart during refresh and fits both themes', async ({
  page, request, administrator, baseURL,
}) => {
  const unauthenticated = await request.get(apiPath);
  expect(unauthenticated.status()).toBe(401);
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = (language:'ru'|'en') =>
    page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
  expect((await profile('ru')).status()).toBe(200);
  await page.goto('/admin/observability');
  const link = page.getByRole('link',{name:'Кластер',exact:true});
  await expect(link).toBeVisible();
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(path);
  await expect(link).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{name:'Кластер',exact:true})).toBeVisible();
  await expect(page.getByText('PostgreSQL 17')).toBeVisible();
  await expect(page.getByText('Готов к работе',{exact:true})).toBeVisible();

  const snapshot: ClusterStatus = await (await page.request.get(apiPath)).json();
  const node = snapshot.nodes[0]!;
  const secondsBeforeSample = (seconds:number) => new Date(Date.parse(snapshot.sampledAt)-seconds*1000).toISOString();
  let current: ClusterStatus | undefined = {
    ...snapshot,
    nodes:[
      {...node, release:'2.7.1',diagnostics},
      {id:stoppedId,release:'2.7.0',state:'stopped',diagnostics:null,
        startedAt:secondsBeforeSample(7200),lastSeenAt:secondsBeforeSample(35)},
      {id:waitingId,release:'2.7.0',state:'unreachable',diagnostics:null,
        startedAt:secondsBeforeSample(172_800),lastSeenAt:secondsBeforeSample(45)},
    ],
    leaders:[{name:'mail.incoming',nodeId:node.id,expiresAt:secondsBeforeSample(-30)}],
  };
  await page.route('**'+apiPath,route=>route.fulfill(current
    ? {json:current} : {status:503,json:{error:{code:'SERVICE_UNAVAILABLE',message:'Unavailable'}}}));
  const refresh = page.getByRole('button',{name:'Обновить',exact:true});
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Остановлен',{exact:true})).toBeVisible();
  await expect(page.getByText('Нет связи',{exact:true})).toBeVisible();
  await expect(page.getByText('1 из 1',{exact:true})).toBeVisible();
  await expect(page.getByText('Задержка до БД',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Убрать узел'})).toHaveCount(2);
  await expect(refresh).toBeFocused();
  const findings = await captureScreen(page,'cluster','cluster-status');
  for (const finding of Object.values(findings)) expect(finding.truncated).toEqual([]);

  const stopped = page.getByRole('listitem').filter({hasText:stoppedId});
  let removed = false;
  await page.route('**'+apiPath+'/'+stoppedId,route=>{
    expect(route.request().method()).toBe('DELETE');
    if (removed) {
      if (current) current = {...current,nodes:current.nodes.filter(row=>row.id!==stoppedId)};
      return route.fulfill({status:204});
    }
    return route.fulfill({status:409,json:{error:{code:'CONFLICT',message:'Cluster node still reports heartbeats'}}});
  });
  const remove = stopped.getByRole('button',{name:'Убрать узел'});
  await remove.focus();
  await page.keyboard.press('Enter');
  const confirmation = page.getByRole('dialog',{name:'Убрать узел из списка?'});
  await expect(confirmation.getByRole('button',{name:'Отмена'})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await page.keyboard.press('Enter');
  await confirmation.getByRole('button',{name:'Убрать узел',exact:true}).click();
  await expect(confirmation.getByRole('alert')).toHaveText('Узел снова отправляет сигналы. Обновите список узлов.');
  removed = true;
  await confirmation.getByRole('button',{name:'Убрать узел',exact:true}).click();
  await expect(stopped).toHaveCount(0);
  await expect(refresh).toBeFocused();

  await page.setViewportSize({width:390,height:844});
  await page.goto('/admin/observability');
  const menu = page.getByRole('button',{name:'Открыть меню'});
  await menu.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('link',{name:'Кластер',exact:true}).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('main')).toBeFocused();

  const rolling = current;
  current = undefined;
  await refresh.click();
  await expect(page.getByRole('alert')).toBeVisible();
  current = {...rolling,database:{major:17,writable:false},nodes:[]};
  await refresh.click();
  await expect(page.getByRole('heading',{name:'Нет данных об узлах'})).toBeVisible();
  await expect(page.getByText('Только чтение',{exact:true})).toBeVisible();

  current = {...rolling,nodes:rolling.nodes.map((row,index)=>index ? row : {...row,state:'degraded'})};
  expect((await profile('en')).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Cluster',exact:true})).toBeVisible();
  await expect(page.getByText('Degraded',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeVisible();
});

test('observability keeps each node heartbeat and job leadership visible across the overview and jobs', async ({
  page, administrator, baseURL,
}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).status()).toBe(200);
  const cluster = await page.request.get(apiPath);
  expect(cluster.status()).toBe(200);
  const snapshot:ClusterStatus = await cluster.json();
  const health = await page.request.get('/api'+operationalPath);
  expect(health.status()).toBe(200);
  const data:ObservabilityHealth = await health.json();
  const primary = {...snapshot.nodes[0]!,release:'2.7.1',diagnostics};
  const standby = {...primary,id:standbyId,diagnostics:{...diagnostics,inFlight:11,databaseLatencyMs:32}};
  const leaders = [{name:'mail.incoming',nodeId:standby.id,expiresAt:new Date(Date.now()+30_000).toISOString()}];
  await page.route('**/api'+operationalPath,route=>route.fulfill({json:{...data,nodes:[primary,standby],leaders}}));
  await page.goto(operationalPath);
  const byNode = page.getByRole('region',{name:'Показатели по узлам'});
  await expect(byNode.getByText('Задержка до БД',{exact:true})).toHaveCount(2);
  await expect(byNode.getByText('32 мс',{exact:true})).toBeVisible();
  const findings = await captureScreen(page,'cluster','observability');
  for (const finding of Object.values(findings)) expect(finding.truncated).toEqual([]);

  await page.getByRole('link',{name:'Фоновые задачи',exact:true}).click();
  await page.getByRole('listitem').filter({hasText:standbyId}).locator('summary').click();
  await expect(page.getByText('Приём писем',{exact:true})).toHaveCount(2);
  await expect(page.getByText('Лидер',{exact:true})).toHaveCount(1);
  await expect(page.getByText('Резерв',{exact:true})).toHaveCount(1);
  const jobsFindings = await captureScreen(page,'cluster','observability-jobs');
  for (const finding of Object.values(jobsFindings)) expect(finding.truncated).toEqual([]);
});
