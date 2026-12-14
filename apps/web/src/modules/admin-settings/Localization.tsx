import {useId, useLayoutEffect, useRef, useState} from 'react';
import {
  defaultRegionalFormats, languagePackDeleteSchema, languagePackInstallSchema, languagePackManifestSchema,
  languagePackMaxBytes, languagePackRollbackSchema, languagePackSchema, regionalFormatsSchema, siteSettingsPatchSchema,
  indexingLanguages, indexingLanguageSchema, type AppLocale, type IndexingLanguage, type LanguagePack, type Page,
  type SiteSettings, type languagePackRevisionSchema,
} from '@taskcup/shared';
import {send, RequestError} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {useResource, useTask} from '../../ui/hooks';
import {LocaleSelect, localeName} from '../../ui/LocaleSelect';
import {RegionalFormatsFields} from '../../ui/RegionalFormatsFields';
import {useSitePresentation} from './presentation';
import {SystemFieldLabelsPanel} from './SystemFieldLabels';

const settingsPath = '/admin/settings';
const packsPath = '/site/language-packs';
const managePacks = settingsPath + '/language-packs/';
type PackManifest = ReturnType<typeof languagePackManifestSchema.parse>;
const indexLocales: Record<Exclude<IndexingLanguage, 'simple'>, string> = {
  russian: 'ru', arabic: 'ar', danish: 'da', dutch: 'nl', english: 'en', finnish: 'fi', french: 'fr', german: 'de',
  hungarian: 'hu', italian: 'it', norwegian: 'nb', portuguese: 'pt', romanian: 'ro', spanish: 'es', swedish: 'sv', turkish: 'tr',
};

export function AdminLocalization() {
  const {t} = useText();
  const {user} = useSession();
  const canManage = user?.actions?.includes('admin-settings.manage');
  const settings = useResource<SiteSettings>(canManage ? settingsPath : null);
  return <>
    <Title title={t('admin-settings.localization')} />
    {!canManage ? <Notice error="FORBIDDEN" /> : settings.error ? <section className="panel site-settings-panel">
      <Notice error={settings.error} />
      <button type="button" className="btn" onClick={settings.refresh}>{t('workspace.retry')}</button>
    </section> : settings.data
      ? <LocalizationSettings key={settings.data.version} initial={settings.data} reload={settings.refresh} />
      : <Loading />}
  </>;
}

function LocalizationSettings({initial, reload}: {initial: SiteSettings; reload: () => void}) {
  const {locale, t} = useText();
  const {refresh} = useSitePresentation();
  const [settings, setSettings] = useState(initial);
  const [language, setLanguage] = useState(settings.language);
  const [indexingLanguage, setIndexingLanguage] = useState(settings.indexingLanguage ?? 'russian');
  const [formats, setFormats] = useState(settings.regionalFormats ?? defaultRegionalFormats);
  const task = useTask();
  const keys = new Set([...Object.keys(formats), ...Object.keys(settings.regionalFormats ?? {})] as Array<keyof typeof formats>);
  const changed = language !== settings.language || indexingLanguage !== (settings.indexingLanguage ?? 'russian') ||
    [...keys].some(field => formats[field] !== settings.regionalFormats?.[field]);
  const languageNames = new Intl.DisplayNames(locale, {type: 'language'});
  const validFormats = regionalFormatsSchema.safeParse(formats);
  const patternFields = [
    ['datePattern', 'admin-settings.customDatePattern'],
    ['timePattern', 'admin-settings.customTimePattern'],
    ['dateTimePattern', 'admin-settings.customDateTimePattern'],
  ] as const;
  return <div className="site-settings">
    <form className="panel site-settings-panel" onSubmit={event => {
      event.preventDefault();
      if (!changed || !validFormats.success || task.busy) return;
      void task.run(async () => {
        setSettings(await send<SiteSettings>(settingsPath, 'PATCH', siteSettingsPatchSchema, {
          version:settings.version, language, indexingLanguage, regionalFormats:validFormats.data,
        }));
        refresh();
      }, 'workspace.saved');
    }}>
      <h2>{t('admin-settings.regionalFormats')}</h2>
      <p className="muted site-settings-hint">{t('admin-settings.regionalFormatsHelp')}</p>
      <fieldset className="site-settings-fields" disabled={task.busy}>
        <Field label={t('admin-settings.language')}>
          <LocaleSelect value={language} onChange={setLanguage} />
        </Field>
        <Field label={t('admin-settings.indexingLanguage')}>
          <select value={indexingLanguage} onChange={event => {
            const selected = indexingLanguageSchema.safeParse(event.target.value);
            if (selected.success) setIndexingLanguage(selected.data);
          }}>
            {indexingLanguages.map(item => <option value={item} key={item}>
              {item === 'simple' ? t('admin-settings.indexingSimple') : languageNames.of(indexLocales[item])}
            </option>)}
          </select>
        </Field>
        <RegionalFormatsFields value={formats} onChange={setFormats} previewLocale={language} previewZone={settings.timeZone} />
        {patternFields.map(([key, label]) => <Input key={key} label={t(label)} value={formats[key] ?? ''}
          hint="admin-settings.customPatternHint" maxLength={120} dir="ltr"
          aria-invalid={Boolean(formats[key]) && !regionalFormatsSchema.shape[key].safeParse(formats[key]).success}
          onChange={event => {
            const value = event.currentTarget.value;
            setFormats(previous => ({...previous, [key]: value || undefined}));
          }} />)}
        <label className="regional-formats-inherit">
          <input type="checkbox" checked={!!formats.relativeDates} onChange={event => {
            setFormats(previous => ({...previous, relativeDates: event.currentTarget.checked || undefined}));
          }} />
          <span>{t('admin-settings.relativeDates')}</span>
        </label>
      </fieldset>
      <Notice {...task} />
      <div className="site-settings-actions">
        <button type="submit" className="btn primary" disabled={!changed || !validFormats.success || task.busy}>{t('workspace.save')}</button>
        {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
      </div>
    </form>
    <SystemFieldLabelsPanel />
    <LanguagePacksPanel onChange={refresh} />
  </div>;
}

function LanguagePacksPanel({onChange}: {onChange: () => void}) {
  const {t} = useText();
  const listing = useResource<PackManifest>(packsPath);
  const [current, setCurrent] = useState<PackManifest>();
  const [file, setFile] = useState<File>();
  const [candidate, setCandidate] = useState<LanguagePack>();
  const [allowProtected, setAllowProtected] = useState(false);
  const [fileError, setFileError] = useState(false);
  const [invalidMessageKey, setInvalidMessageKey] = useState<string>();
  const [reading, setReading] = useState(false);
  const [remove, setRemove] = useState<AppLocale>();
  const [removed, setRemoved] = useState(false);
  const panelTitle = useRef<HTMLHeadingElement>(null);
  const task = useTask();
  const manifest = current ?? listing.data;
  const installed = manifest?.installed;
  const version = manifest?.version;
  const busy = reading || task.busy;
  const existing = candidate && installed?.includes(candidate.locale);
  useLayoutEffect(() => {
    if (removed) panelTitle.current?.focus();
  }, [removed]);

  async function pick([selected]: File[]) {
    setFile(undefined);
    setCandidate(undefined);
    setAllowProtected(false);
    setFileError(false);
    setInvalidMessageKey(undefined);
    setRemoved(false);
    task.clear();
    if (!selected) return;
    setReading(true);
    try {
      if (selected.size > languagePackMaxBytes) throw new RequestError('INVALID_LANGUAGE_PACK', 400);
      const pack = languagePackSchema.parse(JSON.parse(await selected.text()));
      const bytes = new TextEncoder().encode(JSON.stringify({
        version: 2147483647, allowProtected: false, messages: pack.messages,
      })).byteLength;
      if (bytes > languagePackMaxBytes) throw new RequestError('INVALID_LANGUAGE_PACK', 400);
      setCandidate(pack);
      setFile(selected);
    } catch {
      setFileError(true);
    } finally {
      setReading(false);
    }
  }

  function apply(manifest: PackManifest) {
    setCurrent(manifest);
    onChange();
  }
  function reload() {
    setCurrent(undefined);
    listing.refresh();
  }

  return <section className="panel site-settings-panel">
    <h2 ref={panelTitle} tabIndex={-1}>{t('admin-settings.languagePacks')}</h2>
    <p className="muted site-settings-hint">{t('admin-settings.packsHelp')}</p>
    {listing.error && !installed && <div>
      <Notice error={listing.error} />
      <button type="button" className="btn" onClick={listing.refresh}>{t('workspace.retry')}</button>
    </div>}
    {!installed && !listing.error && <Loading />}
    {installed && <>
      {installed.length ? <ul className="site-language-packs">
        {installed.map(locale => <li key={locale}>
          <strong lang={locale}>{localeName(locale)}</strong>
          <div className="site-settings-actions">
            <a className="btn" href={'/api' + managePacks + locale} download={locale + '.json'}>{t('admin-settings.downloadPack')}</a>
            <button type="button" className="btn" disabled={busy} onClick={() => {
              setRemoved(false);
              setFileError(false);
              setInvalidMessageKey(undefined);
              task.clear();
              setRemove(locale);
            }}>{t('admin-settings.removePack')}</button>
          </div>
        </li>)}
      </ul> : <p className="muted site-settings-hint">{t('admin-settings.noLanguagePacks')}</p>}
      <form className="site-settings-fields" onSubmit={event => {
        event.preventDefault();
        if (!candidate || version === undefined || busy) return;
        void task.run(async () => {
          setInvalidMessageKey(undefined);
          try {
            apply(await send<PackManifest>(managePacks + candidate.locale, 'PUT', languagePackInstallSchema, {
              version, messages:candidate.messages, allowProtected,
            }));
          } catch (error) {
            if (error instanceof RequestError && error.code === 'INVALID_INPUT') {
              const details = error.details;
              if (details && typeof details === 'object' && 'key' in details && typeof details.key === 'string')
                setInvalidMessageKey(details.key);
              throw new RequestError('INVALID_LANGUAGE_PACK', 400);
            }
            throw error;
          }
          setFile(undefined);
          setCandidate(undefined);
        }, 'admin-settings.packSaved');
      }}>
        <FilePicker label={t('admin-settings.packFile')} hint="admin-settings.packFileHint" accept=".json,application/json"
          files={file ? [file] : []} disabled={busy} onFiles={files => void pick(files)} testId="site-language-pack-file" />
        {candidate && <p className="muted site-settings-hint">{t('admin-settings.packLanguage', {name:localeName(candidate.locale)})}</p>}
        {candidate && <label className="regional-formats-inherit">
          <input type="checkbox" checked={allowProtected} disabled={busy} onChange={event => setAllowProtected(event.currentTarget.checked)} />
          <span>{t('admin-settings.packProtected')}</span>
        </label>}
        {reading && <Loading />}
        {invalidMessageKey
          ? <p className="notice error" role="alert">{t('admin-settings.invalidPackMessage', {key:invalidMessageKey})}</p>
          : <Notice error={fileError ? 'INVALID_LANGUAGE_PACK' : task.error} success={task.success} />}
        {removed && <Notice success="admin-settings.packRemoved" />}
        <div className="site-settings-actions">
          <button type="submit" className="btn primary" disabled={!candidate || busy}>
            {t(existing ? 'admin-settings.replacePack' : 'admin-settings.installPack')}
          </button>
          {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
        </div>
      </form>
    </>}
    {version !== undefined && <PackHistory version={version} disabled={busy} onRestore={apply} reload={reload} />}
    {remove && version !== undefined && <RemovePackDialog locale={remove} version={version} close={() => setRemove(undefined)} reload={reload} done={manifest => {
      apply(manifest);
      setRemove(undefined);
      setRemoved(true);
    }} />}
  </section>;
}

function PackHistory({version, disabled, onRestore, reload}: {
  version: number; disabled: boolean; onRestore: (manifest: PackManifest) => void; reload: () => void;
}) {
  const {t, locale, date, number} = useText();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<AppLocale>(locale);
  const [cursors, setCursors] = useState<string[]>([]);
  const [allowProtected, setAllowProtected] = useState(false);
  const task = useTask();
  const path = managePacks + selected;
  const cursor = cursors.at(-1);
  const history = useResource<Page<ReturnType<typeof languagePackRevisionSchema.parse>>>(open
    ? path + '/history?' + new URLSearchParams({limit: '10', ...(cursor && {cursor})}) : null);
  const busy = disabled || task.busy;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('admin-settings.packHistory')}</summary>
    <div className="stack">
      <Field label={t('identity.language')}>
        <LocaleSelect value={selected} disabled={busy} onChange={value => {
          setSelected(value);
          setCursors([]);
          setAllowProtected(false);
          task.clear();
        }} />
      </Field>
      <label className="regional-formats-inherit">
        <input type="checkbox" checked={allowProtected} disabled={busy} onChange={event => setAllowProtected(event.currentTarget.checked)} />
        <span>{t('admin-settings.packProtected')}</span>
      </label>
      <Notice error={history.error ?? task.error} success={task.success} />
      {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={() => {
        reload();
        history.refresh();
      }}>{t('admin-settings.outdated')}</button>}
      {open && !history.data && !history.error && <Loading />}
      {history.data?.items.length === 0 && <p className="muted">{t('admin-settings.packNoHistory')}</p>}
      {!!history.data?.items.length && <ul className="site-language-packs">
        {history.data.items.map(revision => <li key={revision.revision}>
          <div>
            <div className="site-settings-actions">
              <b>{t('admin-settings.packRevision', {version: number(revision.revision)})}</b>
              <span>{t(`admin-settings.packOperation.${revision.operation}`)}</span>
              <bdi>{date(revision.recordedAt)}</bdi>
            </div>
            {revision.changedKeys.length > 0 && <p className="muted" dir="ltr">{revision.changedKeys.join(', ')}</p>}
          </div>
          <button type="button" className="btn" disabled={busy} onClick={() => void task.run(async () => {
            onRestore(await send<PackManifest>(path + '/rollback', 'POST', languagePackRollbackSchema, {
              version, revision: revision.revision, allowProtected,
            }));
            setAllowProtected(false);
            setCursors([]);
            history.refresh();
          }, 'admin-settings.packRestored')}>{t('admin-settings.packRestore')}</button>
        </li>)}
      </ul>}
      <div className="site-settings-actions">
        {cursors.length > 0 && <button type="button" className="btn" onClick={() => setCursors(previous => previous.slice(0, -1))}>
          {t('worklog.previousPage')}
        </button>}
        {history.data?.nextCursor && <button type="button" className="btn" onClick={() => setCursors(previous => [...previous, history.data!.nextCursor!])}>
          {t('worklog.nextPage')}
        </button>}
      </div>
    </div>
  </details>;
}

function RemovePackDialog({locale, version, close, reload, done}: {
  locale: AppLocale; version: number; close: () => void; reload: () => void; done: (manifest: PackManifest) => void;
}) {
  const {t} = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const hint = useId();
  const task = useTask();
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  function cancel() {
    if (!task.busy) close();
  }
  return <dialog ref={dialog} className="site-onboarding" aria-labelledby={title} aria-describedby={hint}
    onCancel={event => {event.preventDefault(); cancel();}}>
    <h2 id={title}>{t('admin-settings.confirmRemovePack', {name:localeName(locale)})}</h2>
    <p id={hint}>{t('admin-settings.confirmRemovePackHelp')}</p>
    <Notice {...task} />
    <div className="site-settings-actions">
      <button type="button" className="btn" autoFocus disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      <button type="button" className="btn danger" disabled={task.busy} onClick={() => void task.run(async () => {
        done(await send<PackManifest>(managePacks + locale, 'DELETE', languagePackDeleteSchema, {version}));
      })}>{t('admin-settings.removePack')}</button>
      {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
    </div>
  </dialog>;
}
