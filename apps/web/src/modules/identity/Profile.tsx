import { Fragment, useState } from 'react';
import {ManagedAccountNotice} from '../sso/ManagedAccountNotice';
import { features } from '../../registry';
import { useSession } from '../../session';
import { useText } from '../../i18n';
import { Field, Input, Notice, Title, Avatar } from '../../ui/components';
import { FilePicker } from '../../ui/FilePicker';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {RegionalFormatsFields} from '../../ui/RegionalFormatsFields';
import { avatarImage, avatarImageTypes } from '../../ui/identity';
import { useTask } from '../../ui/hooks';
import { get, send } from '../../client';
import {useSitePresentation} from '../admin-settings/presentation';
import {
  defaultRegionalFormats,
  profileSchema,
  timeZoneSchema,
  type AppLocale,
  type RegionalFormats,
  type User,
} from '@taskcup/shared';

const timeZones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])];
function ProfileVisibilityFields({user}: {user: Pick<User, 'profileVisibility' | 'emailVisibility'>}) {
  const { t } = useText();
  return (
    <div className="field-row profile-wide-fields">
      <Field label={t('identity.profileVisibility')} hint="identity.profileVisibilityHelp">
        <select name="profileVisibility" defaultValue={user.profileVisibility ?? 'public'}>
          <option value="public">{t('identity.profilePublic')}</option>
          <option value="private">{t('identity.profilePrivate')}</option>
        </select>
      </Field>
      <Field label={t('identity.emailVisibility')} hint="identity.emailVisibilityHelp">
        <select name="emailVisibility" defaultValue={user.emailVisibility ?? 'visible'}>
          <option value="visible">{t('identity.emailVisible')}</option>
          <option value="masked">{t('identity.emailMasked')}</option>
          <option value="hidden">{t('identity.emailHidden')}</option>
        </select>
      </Field>
    </div>
  );
}

export function Profile() {
  const { user, setUser } = useSession();
  const { t } = useText();
  const profile = useTask();
  const {settings} = useSitePresentation();
  const defaultTimeZone = settings?.timeZone ?? 'UTC';
  const preview = useTask();
  const [photo, setPhoto] = useState<{file: File; url: string} | null>();
  const [formatsDraft, setFormatsDraft] = useState<RegionalFormats | null>();
  const [languageDraft, setLanguageDraft] = useState<AppLocale | null>();
  const [timeZoneDraft, setTimeZoneDraft] = useState<string>();
  const [formKey, resetForm] = useState(0);
  if (!user) return null;
  const avatar = photo === undefined ? user.avatar : photo?.url;
  const siteFormats = settings?.regionalFormats ?? defaultRegionalFormats;
  const siteLanguage = settings?.language ?? user.language;
  const language = languageDraft === undefined ? (user.languageInherited ? null : user.language) : languageDraft;
  const customFormats = formatsDraft === undefined ? user.regionalFormats : formatsDraft;
  const zone = timeZoneSchema.safeParse(timeZoneDraft ?? (user.timeZoneInherited ? undefined : user.timeZone));
  return (
    <>
      <Title title={t('workspace.profile')} />
      <div className="form-column">
        <section className="panel">
          <div className="profile-heading">
            {avatar ? <img className="profile-avatar" src={avatar} alt="" /> : <Avatar name={user.name} />}
            <div>
              <b>{user.name}</b>
              {user.jobTitle && <p>{user.jobTitle}</p>}
              <p>{user.email}</p>
              <ManagedAccountNotice userId={user.id} />
            </div>
          </div>
          <form
            key={formKey}
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const data = {...Object.fromEntries(form),language,timeZone:form.get('timeZone') || null,
                regionalFormats:formatsDraft, regionalFormatsVersion:user.regionalFormatsVersion,
                ...(photo === undefined ? {} : {avatar: photo?.url ?? null})};
              void profile.run(
                async () => {
                  const saved = await send<User>('/profile', 'PATCH', profileSchema, data);
                  setUser(current => current?.id === saved.id ? {
                    ...saved, keyboardShortcuts: current.keyboardShortcuts, increasedContrast: current.increasedContrast,
                  } : current);
                  setPhoto(undefined);
                  setFormatsDraft(undefined);
                  setLanguageDraft(undefined);
                  setTimeZoneDraft(undefined);
                },
                'workspace.saved',
              );
            }}
          >
            <div className="field-row profile-wide-fields">
              <Input label={t('workspace.name')} name="name" defaultValue={user.name} maxLength={120} required />
              <Input label={t('identity.jobTitle')} name="jobTitle" defaultValue={user.jobTitle ?? ''} maxLength={120} />
            </div>
            <div className="directory-photo">
              <FilePicker
                label={t('identity.avatar')}
                accept={avatarImageTypes.join(',')}
                files={photo ? [photo.file] : []}
                hint="identity.avatarHelp"
                testId="profile-avatar-file"
                disabled={profile.busy || preview.busy}
                onFiles={([file]) => {
                  if (!file) {
                    setPhoto(undefined);
                    preview.clear();
                    return;
                  }
                  void preview.run(async () => setPhoto({file, url: await avatarImage(file)}));
                }}
              />
              {avatar && <button className="text-btn" type="button" disabled={profile.busy || preview.busy} onClick={() => setPhoto(null)}>
                {t('identity.removeAvatar')}
              </button>}
              <Notice {...preview} />
            </div>
            <div className="field-row profile-wide-fields">
              <Field label={t('identity.language')}>
                <LocaleSelect value={language ?? siteLanguage} onChange={setLanguageDraft}
                  inherit={{label: t('identity.inheritLanguage'), selected: language === null, select: () => setLanguageDraft(null)}} />
              </Field>
              <Field label={t('identity.theme')}>
                <select name="theme" defaultValue={user.theme}>
                  {(['system', 'light', 'dark'] as const).map((theme) => (
                    <option key={theme} value={theme}>
                      {t(`identity.${theme}`)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Input
              label={t('identity.timeZone')}
              name="timeZone"
              list="profile-time-zones"
              defaultValue={user.timeZoneInherited ? '' : user.timeZone ?? ''}
              onChange={event => setTimeZoneDraft(event.currentTarget.value)}
              placeholder={defaultTimeZone}
              hint="identity.timeZoneHint"
              maxLength={100}
            />
            <datalist id="profile-time-zones">
              {timeZones.map(zone => <option key={zone} value={zone} />)}
            </datalist>
            <fieldset className="profile-regional-formats" disabled={profile.busy}>
              <legend>{t('admin-settings.regionalFormats')}</legend>
              <label className="regional-formats-inherit">
                <input type="checkbox" checked={!customFormats} onChange={event => {
                  setFormatsDraft(event.currentTarget.checked ? null : siteFormats);
                }} />
                <span>{t('identity.inheritRegionalFormats')}</span>
              </label>
              <fieldset className="regional-formats-controls" disabled={!customFormats}>
                <RegionalFormatsFields value={customFormats ?? siteFormats} onChange={setFormatsDraft}
                  previewLocale={language ?? siteLanguage} previewZone={zone.success ? zone.data : defaultTimeZone} />
              </fieldset>
            </fieldset>
            <ProfileVisibilityFields user={user} />
            <Notice {...profile} />
            <div className="button-row">
              <button className="btn primary" disabled={profile.busy || preview.busy}>
                {t('workspace.save')}
              </button>
              {profile.error === 'CONFLICT' && <button className="btn" type="button" onClick={() => void profile.run(async () => {
                setUser(await get<User>('/profile'));
                setPhoto(undefined);
                setFormatsDraft(undefined);
                setLanguageDraft(undefined);
                setTimeZoneDraft(undefined);
                resetForm(key => key + 1);
              })}>{t('admin-settings.outdated')}</button>}
            </div>
          </form>
        </section>
        {features.map((f, i) => <Fragment key={i}>{f.profileSlot}</Fragment>)}
      </div>
    </>
  );
}
