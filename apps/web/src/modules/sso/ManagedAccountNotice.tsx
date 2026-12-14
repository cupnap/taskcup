import {useText} from '../../i18n';
import {useUserEvents} from '../../realtime';
import {useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

export function ManagedAccountNotice({userId}:{userId:string}) {
  const {t} = useText();
  const status = useResource<{managed:boolean;domain:string|null}>('/profile/sso');
  useUserEvents(userId,'notification.changed',status.refresh,status.refresh);
  if (!status.data?.managed || !status.data.domain) return null;
  return <p className="sso-profile-notice"><Icon name="globe" />
    {t('sso.managedBy',{domain:status.data.domain})}
  </p>;
}
