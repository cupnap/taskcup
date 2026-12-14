import type {NotificationCustomEvent} from '@taskcup/shared';
import {useText} from '../../i18n';
import {usePages} from '../../ui/hooks';
import {ChoiceSelect, MoreChoices} from '../screens/controls';

export function NotificationEventSelect({path,value,change}: {path:string; value:string; change:(value:string)=>void}) {
  const {t} = useText();
  const events = usePages<NotificationCustomEvent>(path);
  return <>
    <ChoiceSelect label={t('notifications.transitionEvent')} value={value} change={change}
      placeholder={t('notifications.noTransitionEvent')} fallback={t('notifications.unavailableTransitionEvent')}
      choices={events.items.filter(event => !event.archived)} />
    <MoreChoices choices={events} />
  </>;
}
