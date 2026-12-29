// @vitest-environment jsdom
import {act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {projectFunctionScopes,tokenScopeSchema} from '@taskcup/shared';
import {send} from '../../client';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {usePages} from '../../ui/hooks';
import messages from './messages';
import {TokensPage} from './Tokens';

vi.mock('../../client',async original=>({...await original<typeof import('../../client')>(),send:vi.fn()}));
vi.mock('../../session',()=>({useSession:vi.fn()}));
vi.mock('../../ui/hooks',async original=>({...await original<typeof import('../../ui/hooks')>(),usePages:vi.fn()}));
vi.mock('../workspace/header-context',()=>({HeaderContextSlot:()=>null,WorkspaceBreadcrumbs:()=>null}));

let host:HTMLDivElement;
let root:Root;

function listed(items:unknown[]) {
  vi.mocked(usePages).mockReturnValue({items,loaded:true,hasMore:false,busy:false,more:vi.fn(),error:undefined} as unknown as ReturnType<typeof usePages>);
}
async function open() {
  await act(async()=>root.render(<Language value="en"><MemoryRouter><TokensPage/></MemoryRouter></Language>));
}
const button=(name:string)=>[...host.querySelectorAll('button')].find(item=>item.textContent===name)!;
const box=(name:string)=>[...host.querySelectorAll('label')].find(item=>item.textContent===name)!.querySelector('input')!;
const group=()=>[...host.querySelectorAll('fieldset')].find(item=>item.querySelector(':scope > legend')?.textContent==='Individual project features')!;
const functions=()=>[...group().querySelectorAll('input')];
async function toggle(name:string) {await act(async()=>box(name).click());}
async function issue() {
  const name=host.querySelector<HTMLInputElement>('input[name=name]')!;
  name.value='Release assistant';
  await act(async()=>button('Issue token').click());
  return (vi.mocked(send).mock.calls.at(-1)![3] as {scopes:string[]}).scopes;
}

beforeEach(async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.mocked(useSession).mockReturnValue({user:{id:'u1',actions:['tokens.self']}} as unknown as ReturnType<typeof useSession>);
  vi.mocked(send).mockReset().mockResolvedValue({secret:'trk_example'});
  listed([]);
  host=document.body.appendChild(document.createElement('div'));
  root=createRoot(host);
  await open();
  await act(async()=>button('Create token').click());
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('issues a token for the chosen project features without project administration',async()=>{
  expect(functions()).toHaveLength(projectFunctionScopes.length);
  await toggle('Versions');
  await toggle('Fields and screens');
  expect(await issue()).toEqual(['read','project:releases','project:fields']);
});

it('sends only project administration while it includes every feature',async()=>{
  await toggle('Versions');
  await toggle('Project administration');
  expect(functions().every(item=>item.checked&&item.disabled)).toBe(true);
  expect(await issue()).toEqual(['read','project:admin']);
});

it('restores the earlier feature choice after project administration is cleared',async()=>{
  await toggle('Boards');
  await toggle('Project administration');
  await toggle('Project administration');
  expect(functions().filter(item=>item.checked)).toEqual([box('Boards')]);
  expect(functions().some(item=>item.disabled)).toBe(false);
  expect(await issue()).toEqual(['read','project:boards']);
});

it('names the account permission a version token still needs',()=>{
  expect(host.textContent).toContain('“Manage versions”');
});

it('labels every token scope and groups the features of issued tokens',async()=>{
  for (const scope of tokenScopeSchema.options) expect(messages[scope]).toHaveLength(2);
  listed([{id:'t1',name:'Release assistant',scopes:['read','project:releases','project:boards'],createdAt:'2026-12-01T10:00:00Z',
    expiresAt:'2027-02-01T10:00:00Z',lastUsedAt:null,lastUsedIp:null,ownerId:'u1'}]);
  await open();
  expect(host.querySelector('td small')?.textContent).toBe('Read, Project features: Versions, Boards');
});
