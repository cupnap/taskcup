import {useRef, useState} from 'react';
import {exportSettingsSchema, type ExportSettings} from '@taskcup/shared';
import {get, send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

const path = '/admin/export';
const fields = [
  {key: 'maxRows', label: 'export.maxRows', hint: 'export.limitHint', max: 200_000},
  {key: 'maxFilesPerOwner', label: 'export.maxFilesPerOwner', max: 100},
  {key: 'maxBytesPerOwner', label: 'export.maxBytesPerOwner', hint: 'export.storageHint', max: 1024 ** 4},
] as const;

function draftValues({maxRows, maxFilesPerOwner, maxBytesPerOwner}: ExportSettings) {
  return {
    maxRows: String(maxRows),
    maxFilesPerOwner: String(maxFilesPerOwner),
    maxBytesPerOwner: String(maxBytesPerOwner),
  };
}

export function ExportSettingsPage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('export.manage');
  const resource = useResource<ExportSettings>(allowed ? path : null);
  return <>
    <Title title={t('export.title')} />
    {!allowed ? <Notice error="FORBIDDEN" /> : resource.error ? <section className="panel export-settings">
      <Notice error={resource.error} />
      <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
    </section> : resource.data ? <LimitEditor initial={resource.data} /> : <Loading />}
  </>;
}

function LimitEditor({initial}: {initial: ExportSettings}) {
  const {t} = useText();
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState(() => draftValues(initial));
  const input = useRef<HTMLInputElement>(null);
  const save = useTask();
  const reload = useTask();
  const stale = save.error === 'CONFLICT';
  const value: ExportSettings = {
    maxRows: Number(draft.maxRows),
    maxFilesPerOwner: Number(draft.maxFilesPerOwner),
    maxBytesPerOwner: Number(draft.maxBytesPerOwner),
    version: settings.version,
  };
  const valid = exportSettingsSchema.safeParse(value).success;
  const changed = fields.some(({key}) => value[key] !== settings[key]);
  const busy = save.busy || reload.busy;

  return <form className="panel export-settings" onSubmit={event => {
    event.preventDefault();
    if (busy || stale || !valid || !changed) return;
    void save.run(async () => {
      const updated = await send<ExportSettings>(path, 'PATCH', exportSettingsSchema, value);
      setSettings(updated);
      setDraft(draftValues(updated));
    }, 'workspace.saved');
  }}>
    {fields.map(field => <Field key={field.key} label={t(field.label)} hint={'hint' in field ? field.hint : undefined}>
      <input ref={field.key === 'maxRows' ? input : undefined} type="number" value={draft[field.key]} onChange={event => {
        if (!stale) save.clear();
        const next = event.currentTarget.value;
        setDraft(current => ({...current, [field.key]: next}));
      }} min={1} max={field.max} required readOnly={busy} />
    </Field>)}
    <div className="button-row">
      <button type="submit" className="btn primary" disabled={busy || stale || !valid || !changed}>
        {t('workspace.save')}
      </button>
      {stale && <button type="button" className="btn" disabled={busy} onClick={() => void reload.run(async () => {
        const fresh = await get<ExportSettings>(path);
        setSettings(fresh);
        setDraft(draftValues(fresh));
        save.clear();
        input.current?.focus();
      })}>{t('export.reload')}</button>}
    </div>
    {stale && <p className="notice error" role="alert">{t('export.stale')}</p>}
    <Notice error={reload.error ?? (stale ? undefined : save.error)} success={save.success} />
  </form>;
}
