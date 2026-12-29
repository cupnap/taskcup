// @vitest-environment jsdom
import {act,type ReactElement} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {grantableOauthScopes,oauthScopes,projectFunctionScopes} from '@taskcup/shared';
import {command} from '../../client';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {usePages,useResource} from '../../ui/hooks';
import {ClientForm} from './ClientForm';
import {Consent} from './Consent';
import {scopeLabels,type Client} from './model';
import {ScopeTags} from './ScopeTags';

vi.mock('../../client',async original=>({...await original<typeof import('../../client')>(),command:vi.fn()}));
vi.mock('../../session',()=>({useSession:vi.fn()}));
vi.mock('../../ui/hooks',async original=>({...await original<typeof import('../../ui/hooks')>(),usePages:vi.fn(),useResource:vi.fn()}));
vi.mock('../mfa/AdminGate',()=>({AdminGate:({children}:{children:ReactElement})=>children}));

let host:HTMLDivElement;
let root:Root;

async function render(node:ReactElement,path='/oauth/consent?client_id=c1') {
  await act(async()=>root.render(<Language value="en"><MemoryRouter initialEntries={[path]}>{node}</MemoryRouter></Language>));
}
async function consent(scopes:string[]) {
  vi.mocked(useResource).mockReturnValue({refresh:vi.fn(),error:undefined,data:{name:'Release assistant',anonymousRegistration:false,
    unverified:false,scopes,redirect_uri:'https://client.example.test/callback',review_token:'tov_example'}} as unknown as ReturnType<typeof useResource>);
  await render(<Consent/>);
}
const button=(name:string)=>[...host.querySelectorAll('button')].find(item=>item.textContent===name)!;
const input=(name:string)=>[...host.querySelectorAll('label')].find(item=>item.textContent===name)?.querySelector('input');
const names=(selector:string)=>[...host.querySelectorAll(selector)].map(item=>item.closest('label')!.textContent);
async function toggle(name:string) {await act(async()=>input(name)!.click());}
const sent=()=>vi.mocked(command).mock.calls.at(-1)![2] as {scopes?:string[];allow?:boolean};
async function allow() {
  await act(async()=>button('Allow access').click());
  const {scopes}=sent();
  expect(vi.mocked(command).mock.calls.at(-1)![0]).toBe(scopes?'/oauth/consent/narrowed':'/oauth/consent');
  expect(sent().allow).toBe(scopes?undefined:true);
  return scopes;
}

beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.mocked(useSession).mockReturnValue({user:{id:'u1',name:'Alex Example',email:'alex@example.test',actions:['tokens.accounts']},
    signOut:vi.fn()} as unknown as ReturnType<typeof useSession>);
  vi.mocked(usePages).mockReturnValue({items:[],loaded:true,hasMore:false,busy:false,more:vi.fn(),error:undefined});
  vi.mocked(command).mockReset().mockReturnValue(new Promise(()=>{}));
  host=document.body.appendChild(document.createElement('div'));
  root=createRoot(host);
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('grants exactly the request until the person changes it',async()=>{
  const requested=['read','write','project:admin','system:admin','openid','offline_access','manage:webhook'];
  await consent(requested);
  expect(input('All project administration')!.checked).toBe(true);
  expect(await allow()).toBeUndefined();
});

it('replaces project administration with the chosen features',async()=>{
  await consent(['read','write','project:admin','offline_access']);
  await toggle('Only individual features');
  await toggle('Versions');
  await toggle('Read and change data');
  expect(await allow()).toEqual(['read','offline_access','project:releases']);
});

it('returns to the full request after switching back to all project administration',async()=>{
  await consent(['read','project:admin']);
  await toggle('Only individual features');
  await toggle('Boards');
  await toggle('All project administration');
  expect(input('Boards')).toBeUndefined();
  expect(await allow()).toBeUndefined();
});

it('keeps an empty feature choice from being confirmed and says why',async()=>{
  await consent(['read','project:admin']);
  await toggle('Only individual features');
  const reason=document.getElementById(button('Allow access').getAttribute('aria-describedby')!);
  expect(button('Allow access').disabled).toBe(true);
  expect(reason?.textContent).toContain('Select at least one feature');
  await toggle('Versions');
  expect(button('Allow access').disabled).toBe(false);
  expect(button('Allow access').hasAttribute('aria-describedby')).toBe(false);
});

it('declines project administration entirely while keeping other access',async()=>{
  await consent(['read','write','project:admin','project:releases','offline_access']);
  await toggle('No project administration');
  expect(input('No project administration')!.checked).toBe(true);
  expect(host.querySelector('.scope-functions')).toBeNull();
  expect(host.querySelector('[role=status]')?.textContent).toBe('');
  expect(await allow()).toEqual(['read','write','offline_access']);
});

it('requires a feature again after switching from no project administration to individual features',async()=>{
  await consent(['read','project:admin']);
  await toggle('No project administration');
  await toggle('Only individual features');
  expect(input('Only individual features')!.checked).toBe(true);
  expect(button('Allow access').disabled).toBe(true);
  await toggle('Versions');
  expect(button('Allow access').disabled).toBe(false);
  await toggle('No project administration');
  expect(await allow()).toEqual(['read']);
});

it('does not confirm a request for project administration alone after it is declined',async()=>{
  await consent(['project:admin','offline_access']);
  await toggle('No project administration');
  expect(button('Allow access').disabled).toBe(true);
  expect(host.querySelector('[role=status]')?.textContent).toBe('Keep at least one access scope.');
});

it('offers only requested features and never widens the request',async()=>{
  const requested=['read','project:releases','project:boards'];
  await consent(requested);
  expect(names('input[type=checkbox]')).toEqual(['Versions','Boards']);
  expect(host.querySelector('input[type=radio]')).toBeNull();
  await toggle('Boards');
  await toggle('Versions');
  expect(button('Allow access').disabled).toBe(false);
  await toggle('Versions');
  expect(await allow()).toEqual(['read','project:releases']);
});

it('does not confirm a request after all of its access is removed',async()=>{
  await consent(['write','offline_access']);
  await toggle('Read and change data');
  expect(button('Allow access').disabled).toBe(true);
  expect(button('Deny').disabled).toBe(false);
});

it('leaves fixed permissions without switches',async()=>{
  await consent(['read','openid','email']);
  expect(host.querySelector('.oauth-decision input')).toBeNull();
  expect([...host.querySelectorAll('.oauth-permissions li')].map(item=>item.textContent))
    .toEqual(['Read data you can access','User identity','Read email address']);
  expect(await allow()).toBeUndefined();
  expect(sent().allow).toBe(true);
});

it('keeps every selection inside the scopes the server can grant',async()=>{
  const requested=['read','write','project:admin','openid'];
  await consent(requested);
  await toggle('Only individual features');
  for (const name of names('.scope-functions input')) await toggle(name!);
  const scopes=await allow();
  expect(scopes).toEqual(['read','write','openid',...projectFunctionScopes]);
  expect(grantableOauthScopes(requested)).toEqual(expect.arrayContaining(scopes!));
});

it('registers an application with separate project features',async()=>{
  await render(<ClientForm close={vi.fn()} saved={vi.fn()}/>);
  await toggle('Versions');
  await act(async()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(sent().scopes).toEqual(['read','project:releases']);
  await act(async()=>root.unmount());
  root=createRoot(host);
  await render(<ClientForm close={vi.fn()} saved={vi.fn()}/>);
  await toggle('Versions');
  await toggle('Manage project settings');
  await act(async()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(sent().scopes).toEqual(['read','project:admin']);
});

it('offers project features to a service account application but no user-only scopes',async()=>{
  const client={id:'c1',name:'Release robot',redirectUris:[],scopes:['read','project:boards'],clientUri:null,serviceAccountId:'a1'} as unknown as Client;
  await render(<ClientForm client={client} close={vi.fn()} saved={vi.fn()}/>);
  expect(names('input[type=checkbox]')).toEqual(['Read data you can access','Read and change data','Manage project settings',
    'Versions','Components','Boards','Goals','Forms','Reports and timeline','Fields and screens']);
  expect(input('Boards')!.checked).toBe(true);
});

it('labels every OAuth scope and groups project features in lists',async()=>{
  expect(Object.keys(scopeLabels).sort()).toEqual([...oauthScopes].sort());
  await render(<ScopeTags scopes={['read','project:releases','project:goals','offline_access']}/>);
  expect([...host.querySelectorAll('li')].map(item=>item.textContent))
    .toEqual(['Read data you can access','Refresh access while you are away','Project features: Versions, Goals']);
});
