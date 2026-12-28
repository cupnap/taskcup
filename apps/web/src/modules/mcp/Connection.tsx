import {Link} from 'react-router-dom';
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
    <Link to="/profile/mcp">{t('mcp.guide')}</Link>
  </section>;
}
