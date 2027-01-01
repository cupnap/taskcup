import {useState} from 'react';
import {Link} from 'react-router-dom';
import type {McpClient,McpConnection} from '@taskcup/shared';
import {useText,type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Loading,Notice,Title} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Copy,copySelection} from '../vcs/Clipboard';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';

type Guide={name:MessageKey;help:MessageKey;web?:true;open?:{href:string;label:MessageKey;note:MessageKey};setup:(url:string)=>string};
const address=(url:string)=>url;
const guides:Record<McpClient,Guide>={
  claude:{name:'mcp.claude',help:'mcp.claudeHelp',web:true,setup:address,
    open:{href:'https://claude.ai/customize/connectors',label:'mcp.openClaude',note:'mcp.claudeTeam'}},
  chatgpt:{name:'mcp.chatgpt',help:'mcp.chatgptHelp',web:true,setup:address},
  claudeCode:{name:'mcp.claudeCode',help:'mcp.claudeCodeHelp',
    setup:url=>`claude mcp add --scope user --transport http taskcup ${url}\nclaude mcp login taskcup`},
  codex:{name:'mcp.codex',help:'mcp.codexHelp',setup:url=>`codex mcp add taskcup --url ${url}`},
  cursor:{name:'mcp.cursor',help:'mcp.cursorHelp',setup:url=>JSON.stringify({mcpServers:{taskcup:{url}}},null,2)},
  vscode:{name:'mcp.vscode',help:'mcp.vscodeHelp',setup:address},
};

export function AssistantLink() {
  const {t}=useText();
  return <section className="panel int-profile-link"><Icon name="context"/><div>
    <Link to="/profile/mcp">{t('mcp.assistants')}</Link><p>{t('mcp.assistantsHelp')}</p>
  </div></section>;
}

export function Assistants() {
  const {t}=useText();
  const resource=useResource<McpConnection>('/profile/mcp');
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="mcp.assistants"/></HeaderContextSlot>
    <Title title={t('mcp.assistants')}/>
    <p className="int-intro">{t('mcp.assistantsHelp')}</p>
    {resource.error?<Notice error={resource.error}/>:resource.data?<ClientGuide connection={resource.data}/>:<Loading/>}
  </>;
}

function ClientGuide({connection}:{connection:McpConnection}) {
  const {t}=useText();
  const {user}=useSession();
  const [selected,select]=useState<McpClient>('claude');
  const guide=guides[selected];
  const setup=guide.setup(connection.serverUrl);
  const blocked=connection.clients.find(client=>client.id===selected)?.blockedOrigins??[];
  return <section className="panel mcp-panel mcp-assistants">
    <div className="mcp-clients" role="group" aria-label={t('mcp.assistant')}>
      {connection.clients.map(({id})=><button key={id} type="button" className="btn" aria-pressed={id===selected}
        onClick={()=>select(id)}>{t(guides[id].name)}</button>)}
    </div>
    {blocked.length>0 && <div className="notice mcp-blocked" role="status">
      <p>{t('mcp.blocked')} <bdi dir="ltr">{blocked.join(', ')}</bdi></p>
      {user?.actions?.includes('mcp.manage') && <Link to="/admin/mcp">{t('mcp.openSettings')}</Link>}
    </div>}
    <p>{t(guide.help)}{guide.web && <> {t('mcp.webHelp')}</>}</p>
    <div className="mcp-setup"><pre dir="ltr" tabIndex={0}>{setup}</pre><Copy value={setup}/></div>
    {guide.open && <>
      <a className="btn primary mcp-open" href={guide.open.href} target="_blank" rel="noreferrer" onClick={()=>{copySelection(setup);}}>
        {t(guide.open.label)}</a>
      <p className="muted">{t(guide.open.note)}</p>
    </>}
    <p className="muted">{t('mcp.signInHelp')}</p>
  </section>;
}
