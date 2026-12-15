import {createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react';
import {useLocation} from 'react-router-dom';
import {localeDirection, localeSchema, matchLocale, supportedLocales, type AppLocale} from '@taskcup/shared';
import {command, RequestError} from '../../client';
import {registerAppWorker} from '../../pwa/browser';
import {BrandMark} from '../../ui/BrandMark';
import {Icon} from '../../ui/icon';
import {demoCopy, demoFeedbackUrl, demoInstallUrl} from './copy';
import './demo.css';

const DemoMode = createContext({enabled: false, offline: true, dismissed: false, dismiss: () => {}});
const productName = 'Taskcup';
const displayNames = new Map(supportedLocales.map(locale => [locale, new Intl.DisplayNames(locale, {type: 'language'}).of(locale)]));

export function useDemoMode() { return useContext(DemoMode).enabled; }
export function useOfflineEnabled() { return useContext(DemoMode).offline; }

async function probe(language: string | null, signal: AbortSignal) {
  const query = language ? '?' + new URLSearchParams({lang: language}) : '';
  // Use the browser's Accept-Language before the application has set the document language.
  const response = await fetch('/api/demo' + query, {cache: 'no-store', signal});
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Demo discovery failed');
  const data = await response.json() as {language?: unknown};
  return localeSchema.parse(data.language);
}

export function DemoGate({children}: {children: ReactNode}) {
  const {pathname, search} = useLocation();
  const requested = new URLSearchParams(search).get('lang');
  const initialLanguage = useRef(requested);
  const [discovery, setDiscovery] = useState<AppLocale | null>();
  const [unavailable, setUnavailable] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void probe(initialLanguage.current, AbortSignal.any([request.signal, AbortSignal.timeout(3000)])).then(language => {
      if (request.signal.aborted) return;
      if (language === null) void registerAppWorker();
      setDiscovery(language);
    }, () => {
      if (!request.signal.aborted) setUnavailable(true);
    });
    return () => request.abort();
  }, []);
  const entry = /^\/(?:demo|login|setup)?\/?$/i.test(pathname);
  if (discovery === undefined && !unavailable) return null;
  const mode = {enabled: !!discovery, offline: discovery === null, dismissed, dismiss: () => setDismissed(true)};
  return <DemoMode.Provider value={mode}>
    {discovery && <meta name="robots" content="noindex, nofollow" />}
    {entry && discovery ? <DemoEntry language={matchLocale(requested) ?? discovery} /> : children}
  </DemoMode.Provider>;
}

function DemoEntry({language}: {language: AppLocale}) {
  const [locale, setLocale] = useState(language);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<'busy' | 'startError'>();
  const pending = useRef(false);
  const text = demoCopy[locale];
  useEffect(() => {
    const root = document.documentElement;
    const {lang, dir} = root;
    root.lang = locale;
    root.dir = localeDirection(locale);
    return () => { root.lang = lang; root.dir = dir; };
  }, [locale]);

  async function enter(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setStarting(true);
    setError(undefined);
    try {
      const {path} = await command<{path: string}>('/demo', 'POST', {language: locale});
      if (!/^\/boards\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(path)) throw new Error('Invalid board path');
      // Reload the application so its session provider reads the new cookie.
      window.location.replace(path);
    } catch (cause) {
      pending.current = false;
      setStarting(false);
      setError(cause instanceof RequestError && (cause.status === 429 || cause.status === 503) ? 'busy' : 'startError');
    }
  }

  return <main className="demo-entry">
    <title>{text.title}</title>
    <div className="demo-entry-inner">
      <header className="demo-entry-head">
        <div className="brand"><BrandMark /><span>{productName}</span></div>
        <label className="demo-language">
          <span className="sr-only">{text.language}</span>
          <select disabled={starting} value={locale} onChange={event => setLocale(localeSchema.parse(event.target.value))}>
            {supportedLocales.map(option => <option key={option} value={option} lang={option}>{displayNames.get(option)}</option>)}
          </select>
        </label>
      </header>
      <form className="demo-card" onSubmit={event => void enter(event)}>
        <h1>{text.title}</h1>
        <p>{text.description}</p>
        <button className="btn primary demo-enter" type="submit" disabled={starting}>{starting ? text.starting : text.enter}</button>
        {error && <p className="demo-error" role="alert">{text[error]}</p>}
      </form>
      <a className="demo-entry-install" href={demoInstallUrl}>{text.install}</a>
    </div>
  </main>;
}

export function DemoBanner({locale}: {locale: AppLocale}) {
  const {enabled, dismissed, dismiss} = useContext(DemoMode);
  if (!enabled || dismissed) return null;
  const text = demoCopy[locale];
  return <section className="demo-banner" aria-label={text.title}>
    <div className="demo-banner-copy">
      <p>{text.banner}</p>
      <a href={demoInstallUrl} target="_blank" rel="noreferrer">{text.install}</a>
      <a className="demo-feedback" href={demoFeedbackUrl} target="_blank" rel="noreferrer">{text.feedback}</a>
    </div>
    <button className="icon-btn demo-dismiss" type="button" aria-label={text.dismiss} onClick={() => {
      document.getElementById('main')?.focus({preventScroll: true});
      dismiss();
    }}><Icon name="close" /></button>
  </section>;
}
