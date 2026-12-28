import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import type {Action} from '@taskcup/shared';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';
import {MemoryRouter} from 'react-router-dom';
import {Consent} from '../oauth/Consent';
import {McpAdmin} from './Admin';

vi.mock('../../session',()=>({useSession:vi.fn()}));
vi.mock('../../ui/hooks',async original=>({...await original<typeof import('../../ui/hooks')>(),useResource:vi.fn()}));

function as(actions:Action[]){
  vi.mocked(useSession).mockReturnValue({user:{actions}} as unknown as ReturnType<typeof useSession>);
}

it('reads server settings only for administrators with the MCP management grant',()=>{
  vi.mocked(useResource).mockReturnValue({refresh:vi.fn()});
  as(['mcp.connect']);
  expect(renderToStaticMarkup(<McpAdmin/>)).toContain('role="alert"');
  expect(useResource).toHaveBeenLastCalledWith(null);
  as(['mcp.manage']);
  expect(renderToStaticMarkup(<McpAdmin/>)).toContain('role="status"');
  expect(useResource).toHaveBeenLastCalledWith('/admin/mcp');
});

it('renders stored groups, client domains and authentication modes in both interface languages',()=>{
  as(['mcp.manage']);
  vi.mocked(useResource).mockImplementation(path=>({refresh:vi.fn(),data:path?
    {version:9,groups:['manage'],allowedDomains:['reports.example.test'],registrationOrigins:['https://client.example.test'],serverUrl:'https://taskcup.example.test/mcp',allowApiTokens:false}:undefined}));
  for (const [locale,label] of [['ru','Разрешённые домены клиентов'],['en','Allowed client domains']] as const){
    const html=renderToStaticMarkup(<Language value={locale}><MemoryRouter><McpAdmin/></MemoryRouter></Language>);
    expect(html).toContain(label);
    expect(html).toContain(locale==='ru'?'точных HTTPS-адресов из списка доверенных адресов регистрации':'exact HTTPS origin in the trusted registration list');
    expect(html).toContain(locale==='ru'?'Инструменты по группам':'Tools by group');
    expect(html).toContain('reports.example.test');
    expect(html).toContain('https://client.example.test');
    expect(html).toMatch(/<input[^>]*aria-labelledby="mcp-label-manage"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*aria-labelledby="mcp-token-label"[^>]*checked=""/);
  }
});

it('provides the configured server URL for copying and links to the assistant guide',()=>{
  as(['mcp.manage']);
  const serverUrl='https://taskcup.логистика.example/mcp';
  vi.mocked(useResource).mockImplementation(path=>({refresh:vi.fn(),data:path?
    {version:1,groups:['read'],allowedDomains:[],registrationOrigins:[],allowApiTokens:true,serverUrl}:undefined}));
  for (const locale of ['ru','en'] as const){
    const html=renderToStaticMarkup(<Language value={locale}><MemoryRouter><McpAdmin/></MemoryRouter></Language>);
    expect(html).toContain('value="'+serverUrl+'"');
    expect(html).toContain(locale==='ru'?'Скопировать адрес':'Copy URL');
    expect(html).toContain('href="/profile/mcp"');
  }
});

it('shows anonymous client names as quoted text in either locale, including after approval',()=>{
  vi.mocked(useSession).mockReturnValue({user:{name:'Администратор',email:'test@example.test'}} as ReturnType<typeof useSession>);
  for(const locale of ['ru','en'] as const){
    for(const [anonymousRegistration,unverified] of [[true,true],[true,false],[false,false]] as const){
      vi.mocked(useResource).mockImplementation(path=>({refresh:vi.fn(),data:path?{
        name:'Мобильный помощник',scopes:['read'],anonymousRegistration,unverified,redirect_uri:'https://dispatch.example.test/callback',
      }:undefined}));
      const html=renderToStaticMarkup(<Language value={locale}><MemoryRouter><Consent/></MemoryRouter></Language>);
      const warning=locale==='ru'?'Приложение не проверено администратором':'This application has not been verified by an administrator';
      expect(html.includes(warning)).toBe(unverified);
      if(anonymousRegistration){
        expect(html).toMatch(/<h1[^>]*><bdi[^>]*>dispatch\.example\.test<\/bdi><\/h1>/);
        expect(html).toContain(locale==='ru'?'«<bdi>Мобильный помощник</bdi>»':'“<bdi>Мобильный помощник</bdi>”');
      }else{
        expect(html).toContain(locale==='ru'?'Запрос доступа</h1>':'Access request</h1>');
        expect(html).toContain('<h2>Мобильный помощник</h2>');
      }
    }
  }
});
