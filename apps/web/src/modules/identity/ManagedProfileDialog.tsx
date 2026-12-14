import {managedProfilePatchSchema, type User} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Input, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {SecurityDialog} from '../mfa/Dialog';

export function ManagedProfileDialog({person, close, saved}: {
  person: User;
  close: () => void;
  saved: (emailChanged: boolean) => void;
}) {
  const {t} = useText();
  const task = useTask();
  return <SecurityDialog title={t('identity.editManagedProfile')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(event.currentTarget));
      void task.run(async () => {
        const updated = await send<User>(`/users/${person.id}/profile`, 'PATCH', managedProfilePatchSchema, data);
        saved(updated.email !== person.email);
      });
    }}>
      <Input label={t('workspace.name')} name="name" maxLength={120} defaultValue={person.name} required data-dialog-focus />
      <Input label={t('mfa.email')} name="email" type="email" maxLength={254} defaultValue={person.email}
        hint="identity.editManagedEmailHelp" required />
      <Notice {...task} />
      <div className="button-row">
        <button className="btn primary" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </SecurityDialog>;
}
