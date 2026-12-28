// @vitest-environment jsdom
import {act, useState} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {command, get} from '../../client';
import {Language} from '../../i18n';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {AdminGate} from './AdminGate';

let verified: boolean;
let issued: number;
let host: HTMLDivElement;
let root: Root;

function respond(input: RequestInfo | URL, init?: RequestInit) {
  const path = input instanceof Request ? input.url : input.toString();
  if (path === '/api/auth/admin/verify') {
    if (init?.method !== 'POST') return Response.json({required: true, verified});
    verified = true;
    return new Response(null, {status: 204});
  }
  if (!verified) return Response.json(
    {error: {code: 'ADMIN_VERIFICATION_REQUIRED', message: 'Verify your password'}}, {status: 403});
  if (init?.method === 'POST') issued++;
  return Response.json({secret: 'issued-' + issued});
}

function TokenForm() {
  const [secret, setSecret] = useState('');
  const task = useTask();
  const issue = () => task.run(async () => setSecret((await command<{secret: string}>('/profile/tokens')).secret));
  return <>
    <button id="issue" disabled={task.busy} onClick={() => void issue()} />
    <button id="issue-and-read" onClick={() => {
      void issue();
      void get('/admin/audit').catch(() => undefined);
    }} />
    <output>{secret}</output>
    <Notice {...task} />
  </>;
}

const settled = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
async function click(selector: string) {
  await act(async () => host.querySelector<HTMLElement>(selector)!.click());
  await settled();
}
async function confirmPassword() {
  host.querySelector<HTMLInputElement>('dialog input[name=password]')!.value = 'test-password';
  await act(async () => host.querySelector<HTMLFormElement>('dialog form')!.requestSubmit());
  await settled();
}

beforeEach(async () => {
  verified = false;
  issued = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => respond(url, init)));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><Language value="en">
    <AdminGate adminPage={false}><TokenForm /></AdminGate>
  </Language></MemoryRouter>));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('finishes the interrupted change once after the password is confirmed', async () => {
  await click('#issue');
  expect(host.querySelector('dialog')).not.toBeNull();
  expect(host.querySelector('[role=alert]')).toBeNull();
  await confirmPassword();
  expect(host.querySelector('dialog')).toBeNull();
  expect(host.querySelector('output')?.textContent).toBe('issued-1');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(issued).toBe(1);
});

it('keeps a one-time result when a read asked for the same confirmation', async () => {
  await click('#issue-and-read');
  await confirmPassword();
  expect(host.querySelector('output')?.textContent).toBe('issued-1');
});

it('explains what is needed when the confirmation is closed', async () => {
  await click('#issue');
  await click('dialog header button');
  expect(host.querySelector('dialog')).toBeNull();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Confirm administrator access to continue.');
  expect(host.querySelector<HTMLButtonElement>('#issue')?.disabled).toBe(false);
  expect(issued).toBe(0);
});
