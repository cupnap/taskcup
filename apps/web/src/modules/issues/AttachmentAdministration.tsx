import { useState } from 'react';
import {
  attachmentStorageInputSchema, issueAttachmentSettingsSchema, type AttachmentMaintenance, type AttachmentStorageSettings, type IssueAttachmentSettings,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Loading, Notice, Title } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { useSession } from '../../session';
import { AttachmentSize } from './AttachmentPreview';

const policiesPath = '/admin/attachments';
const storagePath = policiesPath + '/storage';
const maintenancePolling = {interval: 8000};
type S3Location = {endpoint: string; region: string; bucket: string; prefix: string};
const blankLocation = {endpoint: '', region: 'us-east-1', bucket: '', prefix: ''};

function PolicyForm({initial}: {initial: IssueAttachmentSettings}) {
  const {t} = useText();
  const task = useTask();
  const [settings, setSettings] = useState(initial);
  function toggle(field: 'enabled' | 'thumbnails' | 'zipEnabled') {
    setSettings(previous => ({...previous, [field]: !previous[field]}));
  }
  return <form className="panel attachment-admin-panel" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    void task.run(async () => {
      const saved = await send<IssueAttachmentSettings>(policiesPath, 'PUT', issueAttachmentSettingsSchema, settings);
      setSettings(saved);
    }, 'issues.attachmentPolicySaved');
  }}>
    <h2>{t('issues.attachmentPolicy')}</h2>
    <fieldset disabled={task.busy}>
      <label className="attachment-admin-check">
        <input type="checkbox" checked={settings.enabled} onChange={() => toggle('enabled')}/>
        <span><strong>{t('issues.attachmentEnabled')}</strong><small>{t('issues.attachmentEnabledHint')}</small></span>
      </label>
      <div className="attachment-admin-limit">
        <Input type="number" min={1} max={2147483647} step={1} required
          label={t('issues.attachmentMaxBytes')} value={settings.maxBytes || ''} onChange={event => {
            setSettings(previous => ({...previous, maxBytes: Number(event.target.value)}));
          }}/>
        {settings.maxBytes > 0 && <span className="muted"><AttachmentSize size={settings.maxBytes}/></span>}
      </div>
      <label className="attachment-admin-check">
        <input type="checkbox" checked={settings.thumbnails} onChange={() => toggle('thumbnails')}/>
        <span><strong>{t('issues.attachmentThumbnails')}</strong><small>{t('issues.attachmentThumbnailsHint')}</small></span>
      </label>
      <label className="attachment-admin-check">
        <input type="checkbox" checked={settings.zipEnabled} onChange={() => toggle('zipEnabled')}/>
        <span><strong>{t('issues.attachmentZip')}</strong><small>{t('issues.attachmentZipHint')}</small></span>
      </label>
    </fieldset>
    <div className="attachment-admin-footer">
      <button className="btn primary" disabled={task.busy} type="submit">{t('issues.attachmentSavePolicy')}</button>
      <Notice error={task.error} success={task.success}/>
    </div>
  </form>;
}

function StorageForm({initial}: {initial: AttachmentStorageSettings}) {
  const {t} = useText();
  const task = useTask();
  const [saved, setSaved] = useState(initial);
  const [driver, setDriver] = useState(initial.driver);
  const [location, setLocation] = useState<S3Location>(initial.driver === 's3' ? initial : blankLocation);
  const [key, setKey] = useState('');
  const [secret, setSecret] = useState('');
  const sameLocation = saved.driver === 's3' && saved.credentialsConfigured && saved.endpoint === location.endpoint &&
    saved.region === location.region && saved.bucket === location.bucket && saved.prefix === location.prefix;
  const requireCredentials = !sameLocation || key !== '' || secret !== '';
  function change(field: keyof S3Location, value: string) {
    setLocation(previous => ({...previous, [field]: value}));
  }
  return <form className="panel attachment-admin-panel" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    void task.run(async () => {
      const input = driver === 's3'
        ? {driver, endpoint: location.endpoint, region: location.region, bucket: location.bucket,
          prefix: location.prefix, ...(key && secret ? {accessKeyId: key, secretAccessKey: secret} : {})}
        : {driver};
      const result = await send<AttachmentStorageSettings>(storagePath, 'PUT', attachmentStorageInputSchema, input);
      setSaved(result);
      setDriver(result.driver);
      setLocation(result.driver === 's3' ? result : blankLocation);
      setKey('');
      setSecret('');
    }, 'issues.attachmentStorageSaved');
  }}>
    <h2>{t('issues.attachmentStorage')}</h2>
    <fieldset disabled={task.busy}>
      <Field label={t('issues.attachmentStorageChoice')} hint="issues.attachmentStorageHint">
        <select value={driver} onChange={event => {
          setDriver(event.target.value === 's3' ? 's3' : 'local');
          setKey('');
          setSecret('');
        }}>
          <option value="local">{t('issues.attachmentStorageLocal')}</option>
          <option value="s3">{t('issues.attachmentStorageS3')}</option>
        </select>
      </Field>
      {driver === 's3' && <>
        <Input label={t('issues.attachmentEndpoint')} type="url" required autoComplete="off"
          placeholder={t('issues.attachmentEndpointExample')} value={location.endpoint} onChange={event => change('endpoint', event.target.value)}/>
        <div className="attachment-storage-coordinates">
          <Input dir="ltr" label={t('issues.attachmentBucket')} required autoComplete="off"
            value={location.bucket} onChange={event => change('bucket', event.target.value)}/>
          <Input dir="ltr" label={t('issues.attachmentRegion')} required autoComplete="off"
            value={location.region} onChange={event => change('region', event.target.value)}/>
        </div>
        <Input dir="ltr" label={t('issues.attachmentPrefix')} autoComplete="off"
          value={location.prefix} onChange={event => change('prefix', event.target.value)}/>
        <Input label={t('issues.attachmentAccessKey')} autoComplete="off" type="password" required={requireCredentials}
          value={key} onChange={event => setKey(event.target.value)}/>
        <Input label={t('issues.attachmentSecretKey')} autoComplete="new-password" type="password" required={requireCredentials}
          value={secret} onChange={event => setSecret(event.target.value)}/>
        {sameLocation && <p className="muted">{t('issues.attachmentKeysConfigured')}</p>}
      </>}
    </fieldset>
    <div className="attachment-admin-footer">
      <button className="btn primary" disabled={task.busy} type="submit">{t('issues.attachmentSaveStorage')}</button>
      <Notice error={task.error} success={task.success}/>
    </div>
  </form>;
}

function MaintenancePanel({status}: {status: AttachmentMaintenance}) {
  const {t, number} = useText();
  const {keys, storage} = status;
  return <section className="panel attachment-admin-panel attachment-maintenance">
    <h2>{t('issues.attachmentMaintenance')}</h2>
    <div className="attachment-maintenance-grid">
      <div>
        <h3>{t('issues.attachmentRotation')}</h3>
        <dl>
          <div><dt>{t('issues.attachmentOldFiles')}</dt><dd>{number(keys.filesOnOldKeys)}</dd></div>
          <div><dt>{t('issues.attachmentOldThumbnails')}</dt><dd>{number(keys.thumbnailsOnOldKeys)}</dd></div>
          <div><dt>{t('issues.attachmentUnverifiedKeys')}</dt><dd>{number(keys.unverified)}</dd></div>
          {keys.retiredOnOldKeys > 0 && <div><dt>{t('issues.attachmentOldCopies')}</dt><dd>{number(keys.retiredOnOldKeys)}</dd></div>}
          {keys.missingKeys > 0 && <div><dt>{t('issues.attachmentMissingKeys')}</dt><dd>{number(keys.missingKeys)}</dd></div>}
        </dl>
        {(keys.filesOnOldKeys || keys.thumbnailsOnOldKeys || keys.unverified || keys.retiredOnOldKeys || keys.missingKeys) > 0 &&
          <p className="muted">{t('issues.attachmentKeepKeys')}</p>}
      </div>
      <div>
        <h3>{t('issues.attachmentS3Queue')}</h3>
        <dl>
          <div><dt>{t('issues.attachmentS3Uploads')}</dt><dd>{number(storage.uploads)}</dd></div>
          <div><dt>{t('issues.attachmentS3Deletes')}</dt><dd>{number(storage.deletions)}</dd></div>
          <div><dt>{t('issues.attachmentS3Errors')}</dt><dd>{number(storage.errors)}</dd></div>
        </dl>
      </div>
    </div>
  </section>;
}

export function AttachmentAdministration() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('issue.attachments.manage');
  const policy = useResource<IssueAttachmentSettings>(allowed ? policiesPath : null);
  const storage = useResource<AttachmentStorageSettings>(allowed ? storagePath : null);
  const maintenance = useResource<AttachmentMaintenance>(allowed ? policiesPath + '/maintenance' : null, maintenancePolling);
  return <div className="attachment-admin">
    <Title title={t('issues.attachments')}/>
    {allowed ? <div className="attachment-admin-grid">
      {policy.data ? <PolicyForm initial={policy.data}/> : policy.error ? <Notice error={policy.error}/> : <Loading/>}
      {storage.data ? <StorageForm initial={storage.data}/> : storage.error ? <Notice error={storage.error}/> : <Loading/>}
      {maintenance.data ? <MaintenancePanel status={maintenance.data}/> : maintenance.error ? <Notice error={maintenance.error}/> : <Loading/>}
    </div> : <Notice error="FORBIDDEN"/>}
  </div>;
}
