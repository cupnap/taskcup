import {createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import type {NavigationTarget, ProjectSectionsPreference, SidebarSection} from '@taskcup/shared';
import {command, type MutationDetail} from '../../client';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';

type SidebarPreferences = {sections: SidebarSection[]};
type NavigationState = {
  visit: (target: NavigationTarget) => void;
  changed: () => void;
  version: number;
  issueOpened: () => void;
  historyVersion: number;
  sidebar?: SidebarPreferences;
  setSidebar: (value: SidebarPreferences) => void;
  projectSections?: ProjectSectionsPreference;
  setProjectSections: (value: ProjectSectionsPreference) => void;
};
const navigationPaths: Record<NavigationTarget['kind'], string> = {
  project: '/projects/',
  board: '/boards/',
  dashboard: '/dashboards/',
  filter: '/search/filters/',
  plan: '/plans/',
};
export function navigationHref(target: NavigationTarget) {
  return navigationPaths[target.kind] + target.id;
}
// API resources behind navigation targets: a successful change to one of them, including its
// removal, a move to the trash or a star, can rename, hide or pin an entry the sidebar shows.
const navigationResource = /^\/(?:projects|boards|dashboards|plans|query\/filters)\/[^/?]+(?:\/trash(?:\/[^/?]*)?|\/star)?(?:\?|$)/;
export function changesNavigation({method, path}: MutationDetail) {
  return method !== 'GET' && navigationResource.test(path);
}
const State = createContext<NavigationState>({
  visit: () => {}, changed: () => {}, version: 0,
  issueOpened: () => {}, historyVersion: 0, setSidebar: () => {}, setProjectSections: () => {},
});

export function NavigationStateProvider({children}: {children: ReactNode}) {
  const {user} = useSession();
  const demo = useDemoMode();
  return <NavigationSession key={user?.id ?? ''} read={!demo && !!user?.actions?.includes('views.personal.read')}
    write={!demo && !!user?.actions?.includes('views.personal.write')}>
    {children}
  </NavigationSession>;
}

function NavigationSession({children, read, write}: {children: ReactNode; read: boolean; write: boolean}) {
  const saved = useResource<SidebarPreferences>(read ? '/views/sidebar' : null);
  const [sidebar, setSidebar] = useState<SidebarPreferences>();
  const savedSections = useResource<ProjectSectionsPreference>(read ? '/views/project-sections' : null);
  const [projectSections, setProjectSections] = useState<ProjectSectionsPreference>();
  const pending = useRef(new Map<string, NavigationTarget>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const historyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [version, setVersion] = useState(0);
  const [historyVersion, setHistoryVersion] = useState(0);
  const changed = useCallback(() => setVersion(value => value + 1), []);
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(historyTimer.current);
  }, []);
  useEffect(() => {
    if (!read) return;
    const mutated = (event: Event) => {
      if (changesNavigation((event as CustomEvent<MutationDetail>).detail)) changed();
    };
    window.addEventListener('taskcup:mutated', mutated);
    return () => window.removeEventListener('taskcup:mutated', mutated);
  }, [changed, read]);
  const issueOpened = useCallback(() => {
    if (!read) return;
    clearTimeout(historyTimer.current);
    // The server batches view records after a successful issue read.
    historyTimer.current = setTimeout(() => setHistoryVersion(value => value + 1), 650);
  }, [read]);
  const visit = useCallback((target: NavigationTarget) => {
    if (!write) return;
    pending.current.set(target.kind + ':' + target.id, target);
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const targets = [...pending.current.values()];
      pending.current.clear();
      // Navigation history is opportunistic and stays out of the page request.
      for (let start = 0; start < targets.length; start += 20) {
        void command('/views/navigation/visits', 'POST', {targets: targets.slice(start, start + 20)})
          .then(changed, () => {});
      }
    }, 350);
  }, [changed, write]);
  return <State.Provider value={{
    visit, changed, version, issueOpened, historyVersion, sidebar: sidebar ?? saved.data, setSidebar,
    projectSections: projectSections ?? savedSections.data, setProjectSections,
  }}>
    {children}
  </State.Provider>;
}
export const useNavigationState = () => useContext(State);
export function useNavigationVisit(kind: NavigationTarget['kind'], id?: string) {
  const {visit} = useNavigationState();
  useEffect(() => {
    if (id) visit({kind, id});
  }, [id, kind, visit]);
}
export function useIssueVisit(id?: string) {
  const {issueOpened} = useNavigationState();
  useEffect(() => {
    if (id) issueOpened();
  }, [id, issueOpened]);
}
