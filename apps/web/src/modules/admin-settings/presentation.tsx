import {createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode} from 'react';
import type {SiteFeature, SiteSettingsPublic} from '@taskcup/shared';
import {Announcement} from './Announcement';
import {useResource} from '../../ui/hooks';

type PageTitle = {label: string; fallback: boolean};
const Site = createContext<{
  settings?: SiteSettingsPublic;
  refresh: () => void;
  registerTitle?: (title: PageTitle) => () => void;
}>({refresh: () => {}});
const refreshPolicy = {interval: 60000};

export function SitePresentation({children}: {children: ReactNode}) {
  const result = useResource<SiteSettingsPublic>('/site/settings', refreshPolicy);
  const refresh = useCallback(() => window.dispatchEvent(new Event('taskcup:site-settings')), []);
  const {refresh: load} = result;
  const settings = result.data;
  const [titles, setTitles] = useState<PageTitle[]>([]);
  const registerTitle = useCallback((title: PageTitle) => {
    setTitles(current => [...current, title]);
    return () => setTitles(current => current.filter(entry => entry !== title));
  }, []);
  const site = useMemo(() => ({settings, refresh, registerTitle}), [settings, refresh, registerTitle]);
  useEffect(() => {
    window.addEventListener('taskcup:site-settings', load);
    return () => window.removeEventListener('taskcup:site-settings', load);
  }, [load]);
  const name = settings?.name ?? 'Taskcup';
  const page = (titles.filter(entry => !entry.fallback).at(-1) ?? titles.at(-1))?.label;
  useEffect(() => {
    document.title = page && page !== name ? page + ' — ' + name : name;
  }, [name, page]);
  const accent = settings?.appearance.accent;
  const favicon = settings?.appearance.favicon;
  useEffect(() => {
    const root = document.documentElement;
    if (accent) {
      root.dataset.siteAccent = '';
      root.style.setProperty('--site-accent', accent);
    } else {
      delete root.dataset.siteAccent;
      root.style.removeProperty('--site-accent');
    }
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')!;
    link.href = favicon ?? '/pwa/192.png';
    if (favicon) link.dataset.siteFavicon = '';
    else delete link.dataset.siteFavicon;
  }, [accent, favicon]);
  return <Site.Provider value={site}>{children}</Site.Provider>;
}

export function useSitePresentation() {
  return useContext(Site);
}

export function usePageTitle(label: string | undefined, fallback = false) {
  const {registerTitle} = useSitePresentation();
  useEffect(() => {
    if (label) return registerTitle?.({label, fallback});
  }, [registerTitle, label, fallback]);
}

export function useSiteFeature(feature: SiteFeature) {
  return useSitePresentation().settings?.features[feature] ?? true;
}

export function SiteAnnouncement({signedIn = false}: {signedIn?: boolean}) {
  const {settings,refresh} = useSitePresentation();
  const banner = settings?.banner;
  const revision = settings?.bannerRevision;
  if (!banner || !revision || banner.audience === 'signed-in' && !signedIn) return null;
  return <Announcement key={revision+'-'+signedIn} banner={banner} revision={revision} signedIn={signedIn} refresh={refresh}/>;
}
