import {Link,useSearchParams} from 'react-router-dom';
import {hasAction} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Notice,Title} from '../../ui/components';
import {NestedGroups} from './NestedGroups';
import {Sources} from './Sources';

export function DirectorySyncAdmin() {
  const {t} = useText();
  const {user} = useSession();
  const [params] = useSearchParams();
  const nesting = params.get('section')==='groups';
  return <>
    <Title title={t('directory-sync.title')} />
    {!hasAction('directory-sync.manage',user?.actions) ? <Notice error="FORBIDDEN" /> : <div className="directory-sync">
      <nav className="directory-sync-nav" aria-label={t('directory-sync.title')}>
        <Link to="/admin/directory-sync" aria-current={nesting?undefined:'page'}>{t('directory-sync.sources')}</Link>
        <Link to="?section=groups" aria-current={nesting?'page':undefined}>{t('directory-sync.nesting')}</Link>
      </nav>
      {nesting ? <NestedGroups /> : <Sources />}
    </div>}
  </>;
}
