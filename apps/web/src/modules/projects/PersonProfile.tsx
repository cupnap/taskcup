import {useCallback, type RefObject} from 'react';
import {Link} from 'react-router-dom';
import type {ProjectPerson, RosterMember} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Avatar, Loading, Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';

export function PersonProfile({base, person, activity, close, roster}: {
  base: string; person: RosterMember; activity: boolean; close: () => void; roster: RefObject<HTMLTableElement | null>;
}) {
  const {t} = useText();
  const result = useResource<ProjectPerson>(base + '/people/' + person.userId);
  const profile = result.data;
  const restoreFocus = useCallback(() => roster.current?.querySelector<HTMLButtonElement>(
    'button[data-person-id="' + CSS.escape(person.userId) + '"]',
  ) ?? null, [roster,person.userId]);
  return <SecurityDialog title={profile?.name ?? person.name} close={close} focusAfterClose={restoreFocus}>
    {result.error && <Notice error={result.error} />}
    {!result.error && !profile && <Loading />}
    {profile && <div className="person directory-person-profile">
      <Avatar name={profile.name} src={profile.avatar} />
      <div>
        {profile.jobTitle && <div>{profile.jobTitle}</div>}
        {profile.email && <small>{profile.email}</small>}
        {!profile.jobTitle && !profile.email && <p className="muted">{t('projects.profileDetailsUnavailable')}</p>}
      </div>
    </div>}
    {profile && activity && <Link className="btn" to={base + '/activity?' + new URLSearchParams({person: person.userId})}>
      <Icon name="clock" />{t('views.activity')}
    </Link>}
  </SecurityDialog>;
}
