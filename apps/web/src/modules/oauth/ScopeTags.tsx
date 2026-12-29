import {useText} from '../../i18n';
import {useScopeSummary} from '../integrations/project-functions';
import {scopeLabels,type OAuthScope} from './model';

export function ScopeTags({scopes}:{scopes:OAuthScope[]}) {
  const {t}=useText();
  const summary=useScopeSummary();
  return <ul className="oauth-tags" aria-label={t('oauth.access')}>
    {summary(scopes,scope=>t(scopeLabels[scope])).map(label=><li key={label}>{label}</li>)}
  </ul>;
}
