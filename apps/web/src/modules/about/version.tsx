import type {About} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import './about.css';

export const aboutPath = '/about';

export function useVersionLabel() {
  const {t} = useText();
  return (version: string | null) => version ?? t('about.development');
}

export function SidebarVersion({about}: {about?: About}) {
  const {t} = useText();
  const label = useVersionLabel();
  if (!about) return null;
  const version = label(about.version);
  return <Link className="side-version" to={aboutPath} title={t('about.title')}>{t('about.release',{version})}</Link>;
}

export function VersionMenuLink({about}: {about?: About}) {
  const {t} = useText();
  const label = useVersionLabel();
  return <Link to={aboutPath}>
    <Icon name="info"/>{t('about.title')}{about && <span className="menu-version">{label(about.version)}</span>}
  </Link>;
}
