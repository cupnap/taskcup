import {useText} from '../../i18n';
import {Copy} from '../vcs/Clipboard';

export function Connection({url}:{url:string}) {
  const {t}=useText();
  return <section className="panel mcp-panel mcp-connection" aria-labelledby="mcp-connection-title">
    <h2 id="mcp-connection-title">{t('mcp.connection')}</h2>
    <div className="field">
      <label htmlFor="mcp-url">{t('mcp.endpoint')}</label>
      <div className="mcp-endpoint"><input id="mcp-url" value={url} readOnly onFocus={e=>e.target.select()}/>
        <Copy value={url} labelKey="mcp.copyUrl"/></div>
    </div>
    <details className="mcp-catalog mcp-guide">
      <summary>{t('mcp.guide')}</summary>
      <dl>
        <dt>{t('mcp.claude')}</dt><dd>{t('mcp.claudeHelp')}</dd>
        <dt>{t('mcp.chatgpt')}</dt><dd>{t('mcp.chatgptHelp')}</dd>
        <dt>{t('mcp.cursor')}</dt><dd>{t('mcp.cursorHelp')}<pre dir="ltr">{JSON.stringify({mcpServers:{taskcup:{url}}},null,2)}</pre></dd>
        <dt>{t('mcp.vscode')}</dt><dd>{t('mcp.vscodeHelp')}</dd>
      </dl>
      <p>{t('mcp.signInHelp')}</p>
    </details>
  </section>;
}
