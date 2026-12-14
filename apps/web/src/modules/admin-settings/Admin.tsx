import {useId, useRef, useState, type ReactNode} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {
  siteSettingsPatchSchema, type SiteFeature, type SiteSettings, type SiteSettingsPatch,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {useResource, useTask} from '../../ui/hooks';
import {useSitePresentation} from './presentation';
import {ConfigurationAnalysis, UsageStatistics} from './Analytics';
import {WelcomeEditor} from './WelcomeEditor';
import {BannerFields} from './Announcement';
import {ProjectKeyPolicyFields} from './ProjectKeyPolicyFields';
import {CampaignHub} from './CampaignHub';

const settingsPath = '/admin/settings';
const editorSections = ['general', 'banner', 'appearance', 'defaults', 'features', 'advanced', 'onboarding'] as const;
const analysisSections = ['usage', 'configuration'] as const;
type EditorSection = typeof editorSections[number];
type ConfigPatch = Omit<SiteSettingsPatch, 'version'>;
const siteFeatures: SiteFeature[] = ['voting', 'watching', 'unassigned', 'subtasks', 'links', 'attachments'];
const timeZones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])];
const assetTypes = ['image/png', 'image/jpeg', 'image/webp'];

export function AdminSiteSettings() {
  const {t} = useText();
  const {user} = useSession();
  const [params] = useSearchParams();
  const canManage = user?.actions?.includes('admin-settings.manage');
  const canInspect = user?.actions?.includes('admin-settings.inspect');
  const sections = [...(canManage ? editorSections : []), ...(canInspect ? analysisSections : [])];
  const requested = params.get('section');
  const section = sections.find(option => option === requested) ?? sections[0];
  const editor = editorSections.find(option => option === section);
  const campaigns = section === 'onboarding';
  const resource = useResource<SiteSettings>(editor && (!campaigns || !params.has('campaign')) ? settingsPath : null);
  return <>
    <Title title={t('admin-settings.title')} />
    {section ? <div className="site-settings">
      <nav className="site-settings-nav" aria-label={t('admin-settings.title')}>
        {sections.map(option => <Link key={option} to={'?section=' + option}
          aria-current={option === section ? 'page' : undefined}>{t(`admin-settings.${option}`)}</Link>)}
      </nav>
      {section === 'usage' && <UsageStatistics />}
      {section === 'configuration' && <ConfigurationAnalysis canManage={!!canManage} />}
      {campaigns && <CampaignHub/>}
      {editor && (!campaigns || !params.has('campaign')) && (resource.error ? <section className="panel site-settings-panel">
        <Notice error={resource.error} />
        <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
      </section> : resource.data
        ? campaigns
          ? <details className="site-default-onboarding" open={!!resource.data.onboarding}>
            <summary>{t('admin-settings.onboardingFallback')}</summary>
            <SettingsSurface key={resource.data.version} initial={resource.data} section={editor} reload={resource.refresh}/>
          </details>
          : <SettingsSurface key={resource.data.version} initial={resource.data} section={editor} reload={resource.refresh}/>
        : <Loading />)}
    </div> : <Notice error="FORBIDDEN" />}
  </>;
}

function SettingsSurface({initial, section, reload}: {initial: SiteSettings; section: EditorSection; reload: () => void}) {
  const {refresh} = useSitePresentation();
  const [settings, setSettings] = useState(initial);
  async function save(patch: ConfigPatch) {
    setSettings(await send<SiteSettings>(settingsPath, 'PATCH', siteSettingsPatchSchema, {version: settings.version, ...patch}));
    refresh();
  }
  return <SettingsEditor key={section} settings={settings} section={section} save={save} reload={reload} />;
}

function Check({label, checked, onChange}: {label: string; checked: boolean; onChange: (value: boolean) => void}) {
  return <label className="site-settings-check">
    <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)}/>
    <span>{label}</span>
  </label>;
}

function Choice<T extends string>({label, value, choices, onChange, hint}: {
  label: string; value: T; choices: ReadonlyArray<readonly [T, string]>; onChange: (value: T) => void; hint?: string;
}) {
  return <Field label={label} hintText={hint}>
    <select value={value} onChange={event => {
      const option = choices.find(([key]) => key === event.target.value);
      if (option) onChange(option[0]);
    }}>
      {choices.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
    </select>
  </Field>;
}

type FormProps = {
  settings: SiteSettings;
  section: EditorSection;
  save: (patch: ConfigPatch) => Promise<void>;
  reload: () => void;
};

function SettingsEditor({settings, section, save, reload}: FormProps) {
  const {t} = useText();
  const task = useTask();
  const [draft, setDraft] = useState(settings);
  const [bannerEnabled, setBannerEnabled] = useState(!!settings.banner);
  const [onboardingEnabled, setOnboardingEnabled] = useState(!!settings.onboarding);
  const [attachmentMax, setAttachmentMax] = useState(String(settings.advanced.attachmentMaxMiB ?? ''));
  const [fileReads, setFileReads] = useState(0);
  const zones = useId();
  function change<K extends keyof SiteSettings>(key: K, value: SiteSettings[K]) {
    setDraft(prior => ({...prior, [key]: value}));
  }
  function updateAppearance(key: keyof SiteSettings['appearance'], value: string | null) {
    setDraft(prior => ({...prior, appearance: {...prior.appearance, [key]: value}}));
  }
  function fileReading(delta: 1 | -1) {
    setFileReads(count => count + delta);
  }
  const banner = draft.banner ?? {audience: 'everyone', message: ''};
  const onboarding = draft.onboarding ?? {title: '', message: ''};
  const {name, baseUrl, timeZone, language, mode, appearance, defaults, features, advanced} = draft;
  let controls: ReactNode;
  let patch: ConfigPatch;
  switch (section) {
    case 'general':
      patch = {
        ...(name !== settings.name && {name}),
        ...(baseUrl !== settings.baseUrl && {baseUrl}),
        ...(timeZone !== settings.timeZone && {timeZone}),
        ...(language !== settings.language && {language}),
        ...(mode !== settings.mode && {mode}),
      };
      controls = <>
        <Input label={t('admin-settings.name')} value={name} onChange={event => change('name', event.target.value)}
          maxLength={120} required />
        <Input label={t('admin-settings.baseUrl')} type="url" value={baseUrl}
          onChange={event => change('baseUrl', event.target.value)} hint="admin-settings.baseUrlHint" maxLength={2048} required />
        <Choice label={t('admin-settings.mode')} value={mode} choices={(['private', 'public'] as const).map(value => [value, t(`admin-settings.${value}`)])}
          onChange={value => change('mode', value)} hint={t('admin-settings.modeHint')} />
        <div className="site-settings-grid">
          <Field label={t('admin-settings.language')}>
            <LocaleSelect value={language} onChange={value => change('language', value)} />
          </Field>
          <Input label={t('admin-settings.timeZone')} value={timeZone} list={zones}
            onChange={event => change('timeZone', event.target.value)} hint="admin-settings.timeZoneHint" maxLength={100} required />
          <datalist id={zones}>{timeZones.map(zone => <option key={zone} value={zone}/>)}</datalist>
        </div>
      </>;
      break;
    case 'banner':
      patch = {banner: bannerEnabled ? banner : null};
      controls = <>
        <Check label={t('admin-settings.bannerEnabled')} checked={bannerEnabled} onChange={setBannerEnabled}/>
        {bannerEnabled && <BannerFields banner={banner} change={value => change('banner',value)}/> }
      </>;
      break;
    case 'appearance':
      patch = {appearance};
      controls = <>
        <Field label={t('admin-settings.accent')} hint="admin-settings.accentHint">
          <input type="color" value={appearance.accent ?? '#145b49'} onChange={event => updateAppearance('accent', event.target.value)}/>
        </Field>
        <button type="button" className="btn site-reset-accent" disabled={!appearance.accent} onClick={() => updateAppearance('accent', null)}>
          {t('admin-settings.themeDefault')}
        </button>
        <div className="site-settings-grid">
          {(['logo', 'favicon'] as const).map(kind => <AssetField key={kind} kind={kind} value={appearance[kind]}
            onChange={value => updateAppearance(kind, value)} onRead={fileReading}/>)}
        </div>
      </>;
      break;
    case 'defaults':
      patch = {defaults};
      controls = <>
        <Choice label={t('admin-settings.emailFormat')} value={defaults.emailFormat} choices={(['html', 'text'] as const).map(value => [value, t(`admin-settings.${value}`)])}
          onChange={emailFormat => change('defaults', {...defaults, emailFormat})}/>
        <Check label={t('admin-settings.notifyOwnChanges')} checked={defaults.notifyOwnChanges}
          onChange={notifyOwnChanges => change('defaults', {...defaults, notifyOwnChanges})}/>
        <div>
          <Check label={t('admin-settings.shareByDefault')} checked={defaults.shareByDefault}
            onChange={shareByDefault => change('defaults', {...defaults, shareByDefault})}/>
          <p className="muted site-settings-hint">{t('admin-settings.shareHint')}</p>
        </div>
      </>;
      break;
    case 'features':
      patch = {features};
      controls = <>
        <p className="muted site-settings-hint">{t('admin-settings.featuresHelp')}</p>
        <div className="site-feature-list">
          {siteFeatures.map(name => <Check key={name} label={t(`admin-settings.${name}`)} checked={features[name]}
            onChange={enabled => change('features', {...features, [name]: enabled})}/>)}
        </div>
      </>;
      break;
    case 'advanced':
      patch = {advanced: {...advanced, attachmentMaxMiB: attachmentMax === '' ? null : Number(attachmentMax)}};
      controls = <>
        <ProjectKeyPolicyFields value={advanced} onChange={policy => change('advanced',{...advanced,...policy})}/>
        <Input label={t('admin-settings.attachmentLimit')} type="number" min={1} max={100}
          value={attachmentMax} onChange={event => setAttachmentMax(event.target.value)} hint="admin-settings.attachmentHint"/>
      </>;
      break;
    case 'onboarding':
      patch = {onboarding: onboardingEnabled ? onboarding : null};
      controls = <>
        <p className="muted site-settings-hint">{t('admin-settings.onboardingHelp')}</p>
        <Check label={t('admin-settings.onboardingEnabled')} checked={onboardingEnabled} onChange={setOnboardingEnabled}/>
        {onboardingEnabled && <WelcomeEditor value={onboarding} change={next => change('onboarding', next)}/>}
      </>;
      break;
  }
  const canSave = !task.busy && fileReads === 0 && Object.keys(patch).length > 0;
  return <form className="panel site-settings-panel" onSubmit={event => {
    event.preventDefault();
    if (canSave) void task.run(() => save(patch), 'workspace.saved');
  }}>
    <h2>{t(`admin-settings.${section}`)}</h2>
    <fieldset disabled={task.busy} className="site-settings-fields">{controls}</fieldset>
    <Notice {...task}/>
    <div className="site-settings-actions">
      <button type="submit" className="btn primary" disabled={!canSave}>{t('workspace.save')}</button>
      {task.error === 'CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
    </div>
  </form>;
}

function AssetField({kind, value, onChange, onRead}: {
  kind: 'logo' | 'favicon'; value: string | null; onChange: (asset: string | null) => void; onRead: (delta: 1 | -1) => void;
}) {
  const {t} = useText();
  const [error, setError] = useState(false);
  const [reading, setReading] = useState(false);
  const currentReader = useRef<FileReader | null>(null);
  function pick([file]: File[]) {
    if (!file || reading) return;
    if (!assetTypes.includes(file.type) || file.size === 0 || file.size > 23 * 1024) {
      setError(true);
      return;
    }
    const reader = new FileReader();
    currentReader.current = reader;
    setError(false);
    setReading(true);
    onRead(1);
    reader.onloadend = () => {
      if (currentReader.current !== reader) return;
      setReading(false);
      onRead(-1);
      if (typeof reader.result === 'string') onChange(reader.result);
      else setError(true);
    };
    reader.readAsDataURL(file);
  }
  return <div className="site-asset">
    <FilePicker label={t(`admin-settings.${kind}`)} accept={assetTypes.join(',')} hint="admin-settings.imageHint"
      disabled={reading} onFiles={pick} testId={'site-' + kind}/>
    {error && <p className="notice error" role="alert">{t('admin-settings.imageError')}</p>}
    {value && <div className="site-asset-preview">
      <img alt={t('admin-settings.imageAlt')} src={value}/>
      <button type="button" className="btn" disabled={reading} onClick={() => {setError(false); onChange(null);}}>{t('admin-settings.removeImage')}</button>
    </div>}
  </div>;
}
