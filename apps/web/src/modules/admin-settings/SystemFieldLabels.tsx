import {useState} from 'react';
import {
  localizationText, systemFieldLabelKeys, systemFieldLabelsSchema,
  type AppLocale, type SystemFieldLabelKey, type SystemFieldLabels,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {useSitePresentation} from './presentation';

export function SystemFieldLabelsPanel() {
  const {locale, t} = useText();
  const [language, select] = useState(locale);
  const path = '/admin/settings/system-field-labels/' + language;
  const labels = useResource<SystemFieldLabels>(path);
  return <section className="panel site-settings-panel">
    <h2>{t('admin-settings.systemFieldLabels')}</h2>
    <div className="site-settings-fields">
      <Field label={t('identity.language')}><LocaleSelect value={language} onChange={select} /></Field>
    </div>
    {labels.error ? <Notice error={labels.error} /> : labels.data
      ? <LabelEditor key={path + '/' + labels.data.version} path={path} current={labels.data} language={language} reload={labels.refresh} />
      : <Loading />}
  </section>;
}

function LabelEditor({path, current, language, reload}: {
  path: string; current: SystemFieldLabels; language: AppLocale; reload: () => void;
}) {
  const {locale, t} = useText();
  const {refresh} = useSitePresentation();
  const [labels, setLabels] = useState(current.labels);
  const [version, setVersion] = useState(current.version);
  const [lastSaved, setLastSaved] = useState(current.labels);
  const [key, setKey] = useState<SystemFieldLabelKey>('fields.title');
  const task = useTask();
  const input = {
    version,
    labels: Object.fromEntries(Object.entries(labels).filter(([, label]) => label.trim())),
  };
  const valid = systemFieldLabelsSchema.safeParse(input);
  const changed = systemFieldLabelKeys.some(field => (labels[field]?.trim() || undefined) !== lastSaved[field]);
  return <form className="site-settings-panel" onSubmit={event => {
    event.preventDefault();
    if (!changed || !valid.success || task.busy) return;
    void task.run(async () => {
      const next = await send<SystemFieldLabels>(path, 'PUT', systemFieldLabelsSchema, valid.data);
      setVersion(next.version);
      setLabels(next.labels);
      setLastSaved(next.labels);
      refresh();
    }, 'workspace.saved');
  }}>
    <fieldset className="site-settings-fields" disabled={task.busy}>
      <Field label={t('screens.selectField')}>
        <select value={key} onChange={event => {
          const next = systemFieldLabelKeys.find(item => item === event.target.value);
          if (next) setKey(next);
        }}>
          {systemFieldLabelKeys.map(field => <option value={field} key={field}>{localizationText(locale, field)}</option>)}
        </select>
      </Field>
      <Input label={t('screens.name')} value={labels[key] ?? ''} lang={language} dir="auto" maxLength={120}
        placeholder={localizationText(language, key)} onChange={event => setLabels({...labels, [key]: event.target.value})} />
    </fieldset>
    <Notice {...task} />
    <div className="site-settings-actions">
      <button type="submit" className="btn primary" disabled={!changed || !valid.success || task.busy}>{t('workspace.save')}</button>
      {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
    </div>
  </form>;
}
