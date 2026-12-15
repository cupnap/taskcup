import {
  createContext,
  useContext,
  useCallback,
  useRef,
  useState,
  useEffect,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react';
import {actionRules, matchLocale, visitorActions, type User} from '@taskcup/shared';
import { command, get, RequestError } from './client';
import { subscribeUser } from './realtime';
import { Language, useText, type Locale } from './i18n';
import {browserLanguage} from './i18n/browser-language';
import { Loading, Notice } from './ui/components';
import { codeOf } from './ui/hooks';
import {clearOffline,rejectOfflineAccount,sessionEndedKey} from './pwa/storage';
import {clearDeviceSession,deviceAccount,deviceSessionRevision,rememberDeviceAccount} from './pwa/browser';
import {watchOffline} from './pwa/sync';
import {useSitePresentation} from './modules/admin-settings/presentation';
import {clearEditorCaches} from './modules/editor/api';
import {forgetQueryHistory} from './modules/query/history-storage';
import {forgetCommentDrafts} from './ui/editor/drafts';
import {useOfflineEnabled} from './modules/demo/Demo';

type SessionUser=User & {anonymous?:true};
type Session = {
  user: SessionUser | null;
  setUser: Dispatch<SetStateAction<SessionUser | null>>;
  signOut: () => Promise<void>;
  setAuthLanguage: (language: Locale) => void;
  required: boolean;
  webSetupEnabled: boolean;
  setupCode?: string;
  setRequired: (value: boolean) => void;
  projectVersion: number;
  refreshProjects: () => void;
};
export const SessionContext = createContext<Session | null>(null);
const authLanguageKey = 'taskcup.auth-language';
function storedAuthLanguage(): Locale | undefined {
  try {
    return matchLocale(window.localStorage.getItem(authLanguageKey));
  } catch {
    return undefined;
  }
}
export function useSession() {
  const session = useContext(SessionContext);
  if (!session) throw new Error('Missing session provider');
  return session;
}
export function SessionError({ error, retry }: { error: string; retry: () => void }) {
  const { t } = useText();
  return (
    <div className="session-error">
      <Notice error={error} />
      <button className="btn" type="button" onClick={retry}>
        {t('workspace.retry')}
      </button>
    </div>
  );
}
function useDeviceSession() {
  const [user, setUserState] = useState<SessionUser | null>(null);
  const signedInRevision = useRef<string|null>(null);
  const setUser = useCallback<Session['setUser']>(next => {
    if (typeof next === 'function') {
      setUserState(next);
      return;
    }
    if (next && !next.anonymous) {
      rememberDeviceAccount(next.id);
      rejectOfflineAccount(next.id);
      signedInRevision.current = deviceSessionRevision();
    } else if (signedInRevision.current) {
      if (signedInRevision.current===deviceSessionRevision()) clearDeviceSession();
      signedInRevision.current = null;
    } else {
      clearOffline();
    }
    setUserState(next);
  }, []);
  return {user,setUser,setUserState,signedInRevision};
}

function useMaintenanceSession(signedInId: string | undefined, setReady: (ready: boolean) => void, setError: (error: string) => void) {
  useEffect(() => {
    if (!signedInId) return;
    function interrupt() {
      setReady(false);
      setError('SITE_MAINTENANCE');
    }
    window.addEventListener('taskcup:site-maintenance', interrupt);
    return () => window.removeEventListener('taskcup:site-maintenance', interrupt);
  }, [signedInId, setReady, setError]);
}

function useLivePreferences(signedInId: string | undefined, setUser: Session['setUser']) {
  useEffect(() => {
    if (!signedInId) return;
    let request = 0;
    function refreshPreferences() {
      const ticket = ++request;
      void get<User>('/profile', {background: true}).then(profile => {
        if (ticket === request) setUser(current => current?.id === profile.id ? {
          ...current, keyboardShortcuts: profile.keyboardShortcuts, increasedContrast: profile.increasedContrast,
        } : current);
      }, () => undefined);
    }
    const unsubscribe = subscribeUser(signedInId, 'identity.preferences.changed', refreshPreferences, refreshPreferences);
    return () => {
      request++;
      unsubscribe();
    };
  }, [signedInId, setUser]);
}

export function SessionProvider({children,sessionIndependent = false,renderError,setupCode}:{
  children:ReactNode;
  sessionIndependent?:boolean;
  renderError?:(code:string,retry:()=>void)=>ReactNode;
  setupCode?:string;
}) {
  const {user,setUser,setUserState,signedInRevision} = useDeviceSession();
  const offline = useOfflineEnabled();
  const [authLanguage, setAuthLanguage] = useState(storedAuthLanguage);
  const [setupLanguage, setSetupLanguage] = useState<Locale>();
  const [required, setRequired] = useState(false);
  const {settings, refresh: refreshSite} = useSitePresentation();
  const signedInId = user && !user.anonymous ? user.id : undefined;
  const timeZone = user?.timeZoneInherited ? settings?.timeZone ?? user.timeZone : user?.timeZone ?? settings?.timeZone;
  const language = user && !user.anonymous
    ? (user.languageInherited ? settings?.language ?? user.language : user.language)
    : required ? setupLanguage ?? browserLanguage() : authLanguage ?? settings?.language ?? 'en';
  const regionalFormats = user?.regionalFormats ?? settings?.regionalFormats;
  const hasPack = settings?.installedLanguages?.includes(language);
  const languagePackVersion = hasPack ? settings?.languagePacksVersion : undefined;
  function changeAuthLanguage(next: Locale) {
    setAuthLanguage(next);
    try {
      window.localStorage.setItem(authLanguageKey, next);
    } catch {
      // The selection still applies while the application stays open.
    }
  }
  async function signOut() {
    try {
      await command('/auth/logout');
    } catch (error) {
      if (!(error instanceof RequestError && error.code === 'UNAUTHENTICATED')) throw error;
    }
    if (signedInId) {
      clearEditorCaches();
      forgetCommentDrafts(signedInId);
      forgetQueryHistory(signedInId);
    }
    setUser(null);
  }
  const [webSetupEnabled, setWebSetupEnabled] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const [projectVersion, version] = useState(0);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const setup = await get<{required:boolean; webSetupEnabled:boolean; visitorId?:string}>('/auth/setup');
        if (!active) return;
        setRequired(setup.required);
        setWebSetupEnabled(setup.webSetupEnabled);
        if (!setup.required) {
          try {
            const revision = deviceSessionRevision();
            const profile = await get<User>('/profile');
            if (active && (revision===deviceSessionRevision() || deviceAccount()===profile.id)) setUser(profile);
          } catch (cause) {
            if (!(cause instanceof RequestError && (cause.status === 401 ||
              cause.status === 429 && cause.rateLimitReason === 'taskcup-ip-based'))) throw cause;
            if (active && setup.visitorId && !deviceAccount()) setUser({
              anonymous:true,id:setup.visitorId,sysadmin:false,active:false,status:'inactive',email:'',name:'',
              theme:'system',language:storedAuthLanguage() ?? 'en',actions:visitorActions.filter(action=>actionRules[action].scope==='global'),
            });
          }
        }
        if (active) {
          setError(undefined);
          setReady(true);
        }
      } catch (cause) {
        if (active) setError(codeOf(cause));
      }
    }
    const ended = () => {
      signedInRevision.current = null;
      setUserState(current=>current?.anonymous ? current : null);
    };
    const otherTab = (event:StorageEvent) => {
      if (event.key===sessionEndedKey && event.newValue && signedInRevision.current!==deviceSessionRevision()) {
        active = false;
        ended();
        setError(undefined);
        setReady(true);
      }
    };
    window.addEventListener('storage',otherTab);
    window.addEventListener('taskcup:session-ended', ended);
    void load();
    return () => {
      active = false;
      window.removeEventListener('taskcup:session-ended', ended);
      window.removeEventListener('storage',otherTab);
    };
  }, [attempt,setUser]);
  useEffect(() => {
    if (!signedInId) return;
    // Visitors can still read public editor settings when other features require sign-in.
    window.addEventListener('taskcup:session-ended', clearEditorCaches);
    return () => window.removeEventListener('taskcup:session-ended', clearEditorCaches);
  }, [signedInId]);
  useLivePreferences(signedInId, setUser);
  useMaintenanceSession(signedInId, setReady, setError);
  useEffect(() => {
    document.documentElement.dataset.theme = user?.theme ?? 'system';
  }, [user?.theme]);
  useEffect(() => {
    refreshSite();
  }, [signedInId, refreshSite]);
  useEffect(() => signedInId && offline ? watchOffline(signedInId) : undefined, [signedInId,offline]);
  const retrySession = ()=>retry(value=>value+1);
  return (
    <Language value={language} timeZone={timeZone} regionalFormats={regionalFormats}
      siteVersion={languagePackVersion} documentLanguage>
      <SessionContext.Provider
        value={{
          user: user?.anonymous ? {...user, language, timeZone}
            : user && user.timeZone !== timeZone ? {...user, timeZone} : user,
          setUser,
          signOut,
          setAuthLanguage:required ? setSetupLanguage : changeAuthLanguage,
          required,
          webSetupEnabled,
          setupCode: required && webSetupEnabled ? setupCode : undefined,
          setRequired: value => {
            if (required && !value) {
              changeAuthLanguage(language);
              refreshSite();
            }
            setRequired(value);
          },
          projectVersion,
          refreshProjects: () => version((v) => v + 1),
        }}
      >
        {sessionIndependent ? children : error ? (
          renderError?.(error,retrySession) ?? <SessionError error={error} retry={retrySession} />
        ) : ready ? (
          children
        ) : (
          <Loading />
        )}
      </SessionContext.Provider>
    </Language>
  );
}
