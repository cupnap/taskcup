import type {NavigationEntry, NavigationTarget} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Icon} from '../../ui/icon';
import {Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {useNavigationState, useNavigationVisit} from './navigation-state';
import {useDemoMode} from '../demo/Demo';

export function NavigationStar({kind, id, entry}: NavigationTarget & {entry?: NavigationEntry}) {
  const {user} = useSession();
  const canStar = !useDemoMode() && user?.actions?.includes('views.personal.write');
  const path = '/views/navigation/' + kind + '/' + id;
  const saved = useResource<NavigationEntry>(canStar && !entry ? path : null);
  const {changed} = useNavigationState();
  const {t} = useText();
  const task = useTask();
  const item = entry ?? saved.data;
  if (!canStar || !item) return null;
  const label = t(item.starred ? 'views.unstar' : 'views.star');
  return <>
    <button className="icon-btn views-star" type="button" aria-label={label} title={label}
      aria-pressed={item.starred} disabled={task.busy} onClick={() => void task.run(async () => {
        await command(path + '/starred', 'PUT', {starred: !item.starred});
        saved.refresh();
        changed();
      })}>
      <Icon name="star" />
    </button>
    <Notice error={task.error} />
  </>;
}

export function VisitedStar({kind, id}: NavigationTarget) {
  useNavigationVisit(kind, id);
  return <NavigationStar key={id} kind={kind} id={id} />;
}
