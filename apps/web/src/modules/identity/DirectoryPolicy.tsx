import {useSession} from '../../session';
import {directoryPolicyPatchSchema, type DirectoryPolicy} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

export function DirectoryPolicyPage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('admin.users.manage');
  const policy = useResource<DirectoryPolicy>(allowed ? '/users/policy' : null);
  const settings = policy.data;
  const task = useTask();
  if (!allowed) return <Notice error="FORBIDDEN" />;
  return <>
    <Title title={t('identity.directoryPolicy')} />
    <Notice error={policy.error} />
    {!policy.data && !policy.error && <Loading />}
    {settings && <form className="panel form-column stack" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      void task.run(async () => {
        const allowSiteAccessRequests = values.get('allowSiteAccessRequests') === 'on';
        await send('/users/policy', 'PATCH', directoryPolicyPatchSchema, {
          inactiveDays: Number(values.get('inactiveDays')),
          invitationMode: values.get('invitationMode'),
          ...(allowSiteAccessRequests !== settings.allowSiteAccessRequests && {allowSiteAccessRequests}),
          emailVisibility: values.get('emailVisibility'),
          profileVisibility: values.get('profileVisibility'),
        });
        policy.refresh();
      }, 'workspace.saved');
    }}>
      <Field label={t('identity.invitationMode')} hint="identity.invitationModeHelp">
        <select name="invitationMode" defaultValue={settings.invitationMode}>
          <option value="administrators">{t('identity.invitationAdministrators')}</option>
          <option value="approval">{t('identity.invitationApproval')}</option>
          <option value="everyone">{t('identity.invitationEveryone')}</option>
        </select>
      </Field>
      <Field label={t('identity.siteAccessRequestsPolicy')} hint="identity.siteAccessRequestsPolicyHelp">
        <select name="allowSiteAccessRequests" defaultValue={settings.allowSiteAccessRequests ? 'on' : 'off'}>
          <option value="off">{t('identity.siteAccessRequestsDisabled')}</option>
          <option value="on">{t('identity.siteAccessRequestsEnabled')}</option>
        </select>
      </Field>
      <Input label={t('identity.inactiveDays')} name="inactiveDays" type="number" min={0} max={3650} required
        hint="identity.inactiveDaysHelp" defaultValue={settings.inactiveDays} />
      <div className="field-row profile-wide-fields">
        <Field label={t('identity.emailVisibility')}>
          <select name="emailVisibility" defaultValue={settings.emailVisibility ?? 'individual'}>
            <option value="individual">{t('identity.visibilityIndividual')}</option>
            <option value="masked">{t('identity.emailMasked')}</option>
            <option value="hidden">{t('identity.emailHidden')}</option>
          </select>
        </Field>
        <Field label={t('identity.profileVisibility')}>
          <select name="profileVisibility" defaultValue={settings.profileVisibility ?? 'individual'}>
            <option value="individual">{t('identity.visibilityIndividual')}</option>
            <option value="private">{t('identity.profilePrivate')}</option>
          </select>
        </Field>
      </div>
      <Notice {...task} />
      <button className="btn primary directory-form-submit" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
    </form>}
  </>;
}
