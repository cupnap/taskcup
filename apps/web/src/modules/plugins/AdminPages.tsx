import {pluginModuleTitle} from '@taskcup/shared';
import {Link,useParams} from 'react-router-dom';
import {useText} from '../../i18n';
import {PluginFrame,useModules} from '../plugin-host/PluginSlots';

const context = {slot:'admin.page'} as const;

export function AdminPageLinks() {
  const {locale,t}=useText();
  const items=useModules(context);
  if (!items.length) return null;
  return <nav className="plugin-page-links" aria-label={t('plugins.modules')}>
    {items.map(item=><Link key={item.installationId+'/'+item.key}
      to={'/admin/plugins/'+item.installationId+'/'+item.key}>{pluginModuleTitle(item.title, locale)}</Link>)}
  </nav>;
}

export function AdminPage() {
  const {installation,moduleKey}=useParams();
  const {t}=useText();
  const item=useModules(context).find(row=>row.installationId===installation && row.key===moduleKey);
  return <section>
    <Link to="/admin/plugins">{t('plugins.title')}</Link>
    {item && <PluginFrame key={item.url} item={item} context={context}/>}
  </section>;
}
