import {useEffect,useState} from 'react';
import {useText} from '../../i18n';
import {canInstallApp,installApp,installEvent} from '../../pwa/browser';
import {Icon} from '../../ui/icon';

export function InstallMenu() {
  const {t} = useText();
  const [installable,setInstallable] = useState(canInstallApp);
  useEffect(() => {
    const update = () => setInstallable(canInstallApp());
    window.addEventListener(installEvent,update);
    update();
    return () => window.removeEventListener(installEvent,update);
  },[]);
  return <>
    {installable && <button type="button" onClick={() => void installApp().catch(() => undefined)}>
      <Icon name="download" />
      {t('pwa.install')}
    </button>}
    <a href="/offline.html"><Icon name="download" />{t('pwa.entry')}</a>
  </>;
}
