import {useState} from 'react';
import {linkPreviewSettingsUpdateSchema, type LinkPreviewSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {previewSettingsPath} from './paths';

function SettingsForm({initial}: {initial: LinkPreviewSettings}) {
  const {t} = useText();
  const task = useTask();
  const [saved, setSaved] = useState(initial);
  const [hosts, setHosts] = useState(initial.internalHosts.join('\n'));
  const [limit, setLimit] = useState(initial.fetchesPerMinute === null ? '' : String(initial.fetchesPerMinute));
  const error = task.error === 'CONFLICT' ? 'links.previewStale' : task.error === 'INVALID_INPUT' ? 'links.previewInvalidHost' : undefined;
  return <form className="panel links-preview-settings" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    void task.run(async () => {
      const next = await send<LinkPreviewSettings>(previewSettingsPath, 'PUT', linkPreviewSettingsUpdateSchema, {
        internalHosts: hosts.split('\n').map(host => host.trim()).filter(Boolean),
        fetchesPerMinute: limit.trim() === '' ? null : Number(limit),
        version: saved.version,
      });
      setSaved(next);
      setHosts(next.internalHosts.join('\n'));
    }, 'links.previewSaved');
  }}>
    <p className="muted">{t('links.previewSettingsHelp')}</p>
    <fieldset disabled={task.busy}>
      <Field label={t('links.previewInternal')} hint="links.previewInternalHelp">
        <textarea rows={5} spellCheck={false} autoCapitalize="off" value={hosts}
          onChange={event => setHosts(event.target.value)} />
      </Field>
      <Input type="number" min={1} max={100000} step={1} inputMode="numeric" label={t('links.previewLimit')}
        hint="links.previewLimitHelp" value={limit} onChange={event => setLimit(event.target.value)} />
    </fieldset>
    <div className="links-preview-settings-footer">
      <button className="btn primary" disabled={task.busy} type="submit">{t('issues.save')}</button>
      {error ? <p className="notice error" role="alert">{t(error)}</p> : <Notice error={task.error} success={task.success} />}
    </div>
  </form>;
}

export function PreviewSettings() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('links.previews.manage');
  const settings = useResource<LinkPreviewSettings>(allowed ? previewSettingsPath : null);
  return <div className="links-page">
    <Title title={t('links.previewSettings')} />
    {!allowed ? <Notice error="FORBIDDEN" /> : settings.data ? <SettingsForm initial={settings.data} />
      : settings.error ? <Notice error={settings.error} /> : <Loading />}
  </div>;
}
