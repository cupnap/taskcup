import {useState} from 'react';
import {importSettingsSchema, type ImportSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';

const keys = ['maxSheetRows','activePerUser','activePerProject'] as const;
const mebibyte = 1024 ** 2;
const fileSize = importSettingsSchema.shape.maxFileBytes;
const unpackedSize = importSettingsSchema.shape.maxUnpackedBytes;

export const importFileMebibytes = (bytes: number) => bytes / mebibyte;

export function ImportSettingsPanel({fetchedVersion, settings, error, onSaved, reload}: {
  fetchedVersion?: number;
  settings?: ImportSettings;
  error?: string;
  onSaved: (value:ImportSettings) => void;
  reload: () => void;
}) {
  const {t} = useText();
  return <details className="panel import-card import-settings">
    <summary>{t('import.settings')}</summary>
    {settings ? <ImportSettingsForm key={fetchedVersion} settings={settings} onSaved={onSaved} reload={reload} /> :
      error ? <div className="stack">
        <Notice error={error} />
        <div className="button-row"><button className="btn" type="button" onClick={reload}>{t('import.refresh')}</button></div>
      </div> : <Loading />}
  </details>;
}

function ImportSettingsForm({settings, onSaved, reload}: {
  settings: ImportSettings;
  onSaved: (value:ImportSettings) => void;
  reload: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [version,setVersion] = useState(settings.version);
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    const fields = new FormData(event.currentTarget);
    const limits = {
      maxFileBytes:Math.round(Number(fields.get('maxFileMebibytes')) * mebibyte),
      maxUnpackedBytes:Math.round(Number(fields.get('maxUnpackedMebibytes')) * mebibyte),
      maxSheetRows:Number(fields.get('maxSheetRows')), activePerUser:Number(fields.get('activePerUser')),
      activePerProject:Number(fields.get('activePerProject')), allowUserCreation:fields.has('allowUserCreation'),
      allowProjectRoleGrants:fields.has('allowProjectRoleGrants'), version,
    };
    void task.run(async () => {
      const saved = await send<ImportSettings>('/imports/settings','PUT',importSettingsSchema,limits);
      setVersion(saved.version);
      onSaved(saved);
    },'workspace.saved');
  }}>
    <div className="import-source-fields">
      <Input name="maxFileMebibytes" defaultValue={importFileMebibytes(settings.maxFileBytes)} required disabled={task.busy}
        type="number" step="any" min={importFileMebibytes(fileSize.minValue!)} max={importFileMebibytes(fileSize.maxValue!)}
        label={t('import.settings.maxFileBytes')} />
      <Input name="maxUnpackedMebibytes" defaultValue={importFileMebibytes(settings.maxUnpackedBytes)} required disabled={task.busy}
        type="number" step="any" min={importFileMebibytes(unpackedSize.minValue!)} max={importFileMebibytes(unpackedSize.maxValue!)}
        label={t('import.settings.maxUnpackedBytes')} />
      {keys.map(key => <Input key={key} name={key} defaultValue={settings[key]} required disabled={task.busy}
        type="number" step={1} min={importSettingsSchema.shape[key].minValue ?? undefined}
        max={importSettingsSchema.shape[key].maxValue ?? undefined} label={t(`import.settings.${key}`)} />)}
    </div>
    <label className="import-checkbox">
      <input name="allowUserCreation" type="checkbox" defaultChecked={settings.allowUserCreation} disabled={task.busy} />
      {t('import.settings.allowUserCreation')}
    </label>
    <label className="import-checkbox">
      <input name="allowProjectRoleGrants" type="checkbox" defaultChecked={settings.allowProjectRoleGrants} disabled={task.busy} />
      {t('import.settings.allowProjectRoleGrants')}
    </label>
    <Notice error={task.error} success={task.success} />
    <div className="button-row">
      <button className="btn" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
      {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('import.refresh')}</button>}
    </div>
  </form>;
}
