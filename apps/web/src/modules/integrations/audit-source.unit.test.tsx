import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import type {AuditEntry} from '@taskcup/shared';
import {Language} from '../../i18n';
import {useSession} from '../../session';
import {usePages} from '../../ui/hooks';
import {Audit} from './Audit';

vi.mock('../../session',()=>({useSession:vi.fn()}));
vi.mock('../../ui/hooks',async original=>({...await original<typeof import('../../ui/hooks')>(),usePages:vi.fn()}));

it('names MCP operations and identifies their OAuth client or API token in both languages',()=>{
  vi.mocked(useSession).mockReturnValue({user:{actions:['audit.view']}} as ReturnType<typeof useSession>);
  const read:AuditEntry={
    id:'read',at:'2026-11-29T00:00:00Z',actorId:'user',via:'mcp',credentialId:'token-id',action:'issue.view',objectId:null,
    projectId:null,pluginKey:null,event:null,objectName:null,ip:null,userAgent:'other',outcome:'success',area:'apps',level:'base',details:{method:'POST',route:'/mcp/getIssue'},
  };
  const edit:AuditEntry={...read,id:'edit',oauthClientId:'oauth-client-id',oauthClientName:'Планировщик рейсов',details:{method:'POST',route:'/mcp/editIssue'}};
  vi.mocked(usePages).mockImplementation(path=>({items:path?.startsWith('/admin/audit')?[read,edit]:[],
    loaded:true,hasMore:false,busy:false,more:vi.fn(),error:undefined}));
  for (const [locale,operation,client,token] of [
    ['ru','Изменить задачу','Через MCP · клиент Планировщик рейсов','Через MCP · токен token-id'],
    ['en','Edit an issue','Via MCP · client Планировщик рейсов','Via MCP · token token-id'],
  ] as const){
    const html=renderToStaticMarkup(<Language value={locale}><Audit/></Language>);
    expect(html).toContain('<strong>'+operation+'</strong>');
    expect(html).toContain(client);
    expect(html).toContain(token);
  }
});

it('shows audit area and failures and offers the filtered download',()=>{
  vi.mocked(useSession).mockReturnValue({user:{actions:['audit.view']}} as ReturnType<typeof useSession>);
  const denied:AuditEntry = {
    id:'attempt',at:'2026-11-29T00:00:00Z',actorId:null,via:'system',credentialId:null,action:'auth.sign-in',
    objectId:null,projectId:null,pluginKey:null,event:'signInFailed',objectName:null,ip:null,userAgent:'other',outcome:'failure',
    area:'security',level:'advanced',details:{method:'POST',route:'/auth/login'},
  };
  vi.mocked(usePages).mockImplementation(path=>({items:path?.startsWith('/admin/audit')?[denied]:[],
    loaded:true,hasMore:false,busy:false,more:vi.fn(),error:undefined}));
  const html = renderToStaticMarkup(<Language value="ru"><Audit/></Language>);
  expect(html).toContain('Неудачная попытка входа');
  expect(html).toContain('>Ошибка</span>');
  expect(html).toContain('name="area"');
  expect(html).toContain('Выгрузка журнала');
});
