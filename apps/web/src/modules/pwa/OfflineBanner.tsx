import {useEffect,useState} from 'react';
import {useText} from '../../i18n';

export function OfflineBanner() {
  const {t} = useText();
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const change = () => setOnline(navigator.onLine);
    window.addEventListener('online',change);
    window.addEventListener('offline',change);
    return () => {
      window.removeEventListener('online',change);
      window.removeEventListener('offline',change);
    };
  }, []);
  return online ? null : <div className="offline-app-banner" role="status">
    <a href="/offline.html">{t('pwa.offlineBanner')}</a>
  </div>;
}
