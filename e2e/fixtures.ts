import { expect, type APIRequest, type APIRequestContext, type APIResponse, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base } from './test-artifacts';

export interface Account {name: string; email: string; password: string}

export const owner: Account = {name: 'Пример Владельца', email: 'workspace-owner@example.test', password: 'Длинный-Пароль-379'};

const runDirectory = join(tmpdir(), 'taskcup-e2e-administrators');
const poolFile = join(runDirectory, 'pool.json');

export const uniqueTag = () => randomBytes(4).toString('hex');
export const uniqueEmail = (local: string) => local + '-' + uniqueTag() + '@example.test';
export const projectKey = (prefix: string) => (prefix.slice(0, 3) + uniqueTag().toUpperCase()).slice(0, 10);

export const taskcupHeaders = (baseURL: string) => ({origin: baseURL, 'x-taskcup-request': '1'});

export function setupCode() {
  const code = process.env.TASKCUP_SETUP_CODE;
  if (!code) throw Error('The browser test runner requires a setup code');
  return code;
}

export async function signIn(request: APIRequestContext, account: Account, baseURL: string) {
  const headers = taskcupHeaders(baseURL);
  const response = await request.post('/api/auth/login', {headers, data: {email: account.email, password: account.password}});
  expect(response.status(), await response.text()).toBe(200);
  return headers;
}

// The exclusive project runs as the first-run teardown, so lifecycle has created the owner.
// Only a run filtered to exclusive specs alone reaches an empty instance and creates the owner here.
export async function signInOwner(request: APIRequestContext, baseURL: string) {
  const headers = taskcupHeaders(baseURL);
  const setup = await request.get('/api/auth/setup');
  if ((await setup.json() as {required: boolean}).required)
    expect((await request.post('/api/auth/setup', {headers, data: {...owner, setupCode: setupCode(), language: 'ru'}})).status()).toBe(201);
  return signIn(request, owner, baseURL);
}

export async function projectEvents(page: Page, url: string) {
  const frames: string[] = [];
  const subscribed = new Promise<void>((resolve) => page.on('websocket', (socket) => {
    if (!socket.url().includes('/socket.io/')) return;
    const requests = new Set<string>();
    socket.on('framesent', ({payload}) => {
      const request = /^42(\d+)\["project\.subscribe"/.exec(String(payload));
      if (request) requests.add(request[1]!);
    });
    socket.on('framereceived', ({payload}) => {
      const frame = String(payload);
      const reply = /^43(\d+)\[\{"ok":true\}\]$/.exec(frame);
      if (reply && requests.has(reply[1]!)) resolve();
      frames.push(frame);
    });
  }));
  await page.goto(url);
  await subscribed;
  return {
    delivered: (type: string, ids: string[]) => expect.poll(
      () => ids.filter((id) => !frames.some((frame) => frame.includes('"type":"' + type + '"') && frame.includes(id))),
      {timeout: 30_000},
    ).toEqual([]),
  };
}

async function created<T>(response: Promise<APIResponse>, status: number) {
  const result = await response;
  const text = await result.text();
  expect(result.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function createAdministrator(owner: APIRequestContext, guest: APIRequestContext, headers: Record<string, string>) {
  const tag = uniqueTag();
  const account = {name: 'Пример Администратора ' + tag, email: 'admin-' + tag + '@example.test', password: 'Пароль-Администратора-' + tag};
  const {url, userId} = await created<{url: string; userId: string}>(
    owner.post('/api/invites', {headers, data: {name: account.name, email: account.email}}), 201);
  await created(guest.post('/api/invites/accept', {
    headers, data: {token: new URL(url).searchParams.get('token'), password: account.password},
  }), 204);
  await created(owner.patch('/api/users/' + userId, {headers, data: {sysadmin: true}}), 200);
  return account;
}

export async function prepareAdministrators(owner: APIRequestContext, guest: APIRequestContext, baseURL: string) {
  const count = Number(process.env.E2E_ADMINISTRATOR_COUNT ?? 160);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Playwright administrator count');
  const headers = taskcupHeaders(baseURL);
  await rm(runDirectory, {recursive: true, force: true});
  await mkdir(runDirectory, {recursive: true});
  const pool: Account[] = [];
  while (pool.length < count) {
    // Invitations and promotions share the permission lock. Keep fixture
    // traffic low enough for each request to acquire it under concurrent runs.
    const batch = Math.min(3, count - pool.length);
    pool.push(...await Promise.all(Array.from({length: batch}, () => createAdministrator(owner, guest, headers))));
  }
  await writeFile(poolFile, JSON.stringify(pool));
}

async function claimAdministrator() {
  const pool = JSON.parse(await readFile(poolFile, 'utf8')) as Account[];
  for (const [index, account] of pool.entries()) {
    try {
      await (await open(join(runDirectory, index + '.claim'), 'wx')).close();
      return account;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('All ' + pool.length + ' prepared administrators are taken');
}

async function prepareExclusiveAdministrators(request: APIRequest, baseURL: string) {
  const ownerSession = await request.newContext({baseURL});
  const guestSession = await request.newContext({baseURL});
  try {
    await signInOwner(ownerSession, baseURL);
    await prepareAdministrators(ownerSession, guestSession, baseURL);
  } finally {
    await Promise.all([ownerSession.dispose(), guestSession.dispose()]);
  }
}

export const test = base.extend<{administrator: Account}>({
  administrator: async ({playwright, baseURL}, use, info) => {
    const account = await claimAdministrator().catch(async (error: NodeJS.ErrnoException) => {
      // Selecting only the teardown project skips lifecycle and administrator setup.
      if (info.project.name !== 'exclusive' || error.code !== 'ENOENT') throw error;
      await prepareExclusiveAdministrators(playwright.request, baseURL!);
      return claimAdministrator();
    });
    await use(account);
  },
});

export { expect };
