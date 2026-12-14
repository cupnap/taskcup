import {Link} from 'react-router-dom';
import {useText} from '../../i18n';
import {useResource} from '../../ui/hooks';

const polling={interval:30_000};

export function NetworkWarning() {
  const {data}=useResource<{bypassed:boolean}>('/admin/policies/network-status',polling);
  const {t}=useText();
  if (!data?.bypassed) return null;
  return <aside role="alert" className="notice error">
    {t('policies.bypassWarning')} <Link to="/admin/policies?section=network">{t('policies.network')}</Link>
  </aside>;
}
