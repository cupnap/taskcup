// @vitest-environment jsdom
import {act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {Action} from '@taskcup/shared';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';
import {Assistants} from './Assistants';

vi.mock('../../session',()=>({useSession:vi.fn()}));
vi.mock('../../ui/hooks',async original=>({...await original<typeof import('../../ui/hooks')>(),useResource:vi.fn()}));
vi.mock('../workspace/header-context',()=>({HeaderContextSlot:()=>null,WorkspaceBreadcrumbs:()=>null}));

const url='https://taskcup.example.test/mcp';
let host:HTMLDivElement;
let root:Root;

async function open(actions:Action[]) {
  vi.mocked(useSession).mockReturnValue({user:{actions}} as unknown as ReturnType<typeof useSession>);
  await act(async()=>root.render(<Language value="en"><MemoryRouter><Assistants/></MemoryRouter></Language>));
}
async function choose(name:string) {
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('.mcp-clients button')].find(button=>button.textContent===name)!.click());
}

beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.mocked(useResource).mockReturnValue({refresh:vi.fn(),data:{serverUrl:url,clients:[
    {id:'claude',blockedOrigins:[]},{id:'chatgpt',blockedOrigins:[]},{id:'claudeCode',blockedOrigins:['http://localhost:*']},
    {id:'codex',blockedOrigins:[]},{id:'cursor',blockedOrigins:[]},{id:'vscode',blockedOrigins:[]},
  ]}});
  host=document.body.appendChild(document.createElement('div'));
  root=createRoot(host);
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('gives each assistant its own ready-to-copy setup',async()=>{
  await open(['mcp.connect']);
  const setup=()=>host.querySelector('pre')!.textContent;
  expect(setup()).toBe(url);
  await choose('Codex');
  expect(setup()).toBe('codex mcp add taskcup --url '+url);
  await choose('Claude Code');
  expect(setup()).toBe(`claude mcp add --scope user --transport http taskcup ${url}\nclaude mcp login taskcup`);
  await choose('Cursor');
  expect(JSON.parse(setup()!)).toEqual({mcpServers:{taskcup:{url}}});
});

it('warns about a blocked assistant and offers the settings only to administrators',async()=>{
  await open(['mcp.connect']);
  expect(host.querySelector('.mcp-blocked')).toBeNull();
  await choose('Claude Code');
  expect(host.querySelector('.mcp-blocked')?.textContent).toContain('http://localhost:*');
  expect(host.querySelector('a[href="/admin/mcp"]')).toBeNull();
  await open(['mcp.connect','mcp.manage']);
  expect(host.querySelector('a[href="/admin/mcp"]')).not.toBeNull();
});

it('copies the address in the same click that opens Claude',async()=>{
  const copied:string[]=[];
  document.execCommand=()=>{copied.push((document.activeElement as HTMLTextAreaElement).value);return true;};
  await open(['mcp.connect']);
  const link=host.querySelector<HTMLAnchorElement>('a.mcp-open')!;
  expect(link.href).toBe('https://claude.ai/customize/connectors');
  link.addEventListener('click',event=>event.preventDefault());
  link.focus();
  await act(async()=>link.click());
  expect(copied).toEqual([url]);
  expect(document.activeElement).toBe(link);
  await choose('ChatGPT');
  expect(host.querySelector('a.mcp-open')).toBeNull();
});
