import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode,
} from 'react';
import { legacyKeyboardPreferencesSchema, profilePatchSchema, type User } from '@taskcup/shared';
import { send } from '../../client';
import { useSession } from '../../session';
import { codeOf } from '../../ui/hooks';

export type KeyboardCommand = {
  id: string;
  label: string;
  keys?: string;
  group: 'global' | 'navigation' | 'issue';
  hideInPalette?: boolean;
  run: () => void;
};

type Preferences = { enabled: boolean; contrast: boolean };
type PendingChoices = Partial<Record<keyof Preferences, {userId: string; value: boolean}>>;
type PreferencePatch = Partial<Pick<User, 'keyboardShortcuts' | 'increasedContrast'>>;
const fields = {enabled: 'keyboardShortcuts', contrast: 'increasedContrast'} as const;
const legacyKey = (userId: string) => 'taskcup.keyboard.' + userId;

function readLegacy(userId: string) {
  try {
    const saved = localStorage.getItem(legacyKey(userId));
    if (saved === null) return undefined;
    const value = JSON.parse(saved) as Partial<Preferences> | null;
    return {
      ...(value?.enabled === false ? {keyboardShortcuts: false} : {}),
      ...(value?.contrast === true ? {increasedContrast: true} : {}),
    };
  } catch {
    return {};
  }
}

function forgetLegacy(userId: string) {
  try {
    localStorage.removeItem(legacyKey(userId));
  } catch {
    // Storage can be disabled; the profile already holds the setting.
  }
}

function createRegistry() {
  const commands = new Map<symbol, KeyboardCommand>();
  const listeners = new Set<() => void>();
  let snapshot: readonly KeyboardCommand[] = [];
  function publish() {
    // When two views expose the same command, use the most recently mounted view.
    const distinct = new Map<string, KeyboardCommand>();
    for (const command of commands.values()) distinct.set(command.id, command);
    snapshot = Array.from(distinct.values());
    for (const notify of listeners) notify();
  }
  let pending: {id: string; until: number} | undefined;
  function runPending() {
    if (!pending) return;
    if (performance.now() > pending.until) {
      pending = undefined;
      return;
    }
    const id = pending.id;
    const command = snapshot.find(entry => entry.id === id);
    if (!command) return;
    pending = undefined;
    queueMicrotask(() => command.run());
  }
  return {
    add(command: KeyboardCommand) {
      const token = Symbol(command.id);
      commands.set(token, command);
      publish();
      runPending();
      return () => {
        commands.delete(token);
        publish();
      };
    },
    // Runs a command as soon as the view that offers it mounts, such as an issue panel opened from a board card.
    runWhenAvailable(id: string, waitMs = 10000) {
      pending = {id, until: performance.now() + waitMs};
      runPending();
    },
    cancelPending() {
      pending = undefined;
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {listeners.delete(notify);};
    },
    snapshot: () => snapshot,
  };
}

const Registry = createContext<ReturnType<typeof createRegistry> | null>(null);
const PreferencesContext = createContext<{
  preferences: Preferences;
  change: (key: keyof Preferences, value: boolean) => void;
  error?: string;
}>({preferences: {enabled: true, contrast: false}, change: () => undefined});
const emptyCommands: readonly KeyboardCommand[] = [];
const emptySnapshot = () => emptyCommands;
const noSubscription = () => () => undefined;

export function useKeyboardPreferences() {
  return useContext(PreferencesContext);
}

export function useDeferredCommand() {
  const registry = useContext(Registry);
  return useMemo(() => ({
    run: (id: string) => registry?.runWhenAvailable(id),
    cancel: () => registry?.cancelPending(),
  }), [registry]);
}

export function useKeyboardCommands() {
  const registry = useContext(Registry);
  const snapshot = registry?.snapshot ?? emptySnapshot;
  return useSyncExternalStore(registry?.subscribe ?? noSubscription, snapshot, snapshot);
}

export function useKeyboardCommand(command: KeyboardCommand | undefined) {
  const registry = useContext(Registry);
  const action = useRef(command?.run);
  useLayoutEffect(() => {action.current = command?.run;});
  const {id, label, keys, group, hideInPalette} = command ?? {};
  useLayoutEffect(() => {
    if (id && label && group) return registry?.add({id, label, keys, group, hideInPalette, run: () => action.current?.()});
  }, [registry, id, label, keys, group, hideInPalette]);
}

const symbols = new Set(['?', '/', '.', '-']);
// These combinations stay available when single-key shortcuts are turned off.
export const usesModifier = (keys: string) => /^(?:Mod|Ctrl)\+/.test(keys);

// Match punctuation by the character typed, so the slash key can still invoke the period shortcut in a Russian layout.
function shortcut(event: KeyboardEvent) {
  if (event.altKey || event.getModifierState('AltGraph')) return undefined;
  // Cmd+[ is the browser's Back on a Mac, so this one is bound to Ctrl everywhere.
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === '[' || event.code === 'BracketLeft')) return 'Ctrl+[';
  const letter = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : /^Key([A-Z])$/.exec(event.code)?.[1]?.toLowerCase();
  if (event.ctrlKey || event.metaKey)
    return !event.shiftKey && !(event.ctrlKey && event.metaKey) && letter ? 'Mod+' + letter : undefined;
  if (symbols.has(event.key)) return event.key;
  if (event.shiftKey) return undefined;
  return letter ?? (/^[0-9]$/.test(event.key) ? event.key : /^Digit([0-9])$/.exec(event.code)?.[1]);
}

const interactiveInput = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="listbox"],[role="menu"],[role="grid"],[data-shortcuts-ignore]';

export function KeyboardProvider({children}: {children: ReactNode}) {
  const [registry] = useState(createRegistry);
  const {user, setUser} = useSession();
  const [error, setError] = useState<string>();
  const userId = user && !user.anonymous ? user.id : undefined;
  const [visitor, setVisitor] = useState<Preferences>({enabled: true, contrast: false});
  const [pending, setPending] = useState<PendingChoices>({});
  const preferences = useMemo<Preferences>(() => userId ? {
    enabled: pending.enabled?.userId === userId ? pending.enabled.value : user?.keyboardShortcuts !== false,
    contrast: pending.contrast?.userId === userId ? pending.contrast.value : user?.increasedContrast === true,
  } : visitor, [userId, user?.keyboardShortcuts, user?.increasedContrast, pending, visitor]);
  const activeUser = useRef(userId);
  useLayoutEffect(() => {
    activeUser.current = userId;
    return () => {activeUser.current = undefined;};
  }, [userId]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const save = useCallback((patch: PreferencePatch | {legacyKeyboardPreferences: PreferencePatch}) => {
    if (!userId) return Promise.resolve(false);
    setError(undefined);
    const request = queue.current.then(() => activeUser.current === userId
      ? send<User>('/profile', 'PATCH', profilePatchSchema, patch) : undefined);
    queue.current = request.catch(() => undefined);
    return request.then(saved => {
      if (!saved) return false;
      const fields = 'legacyKeyboardPreferences' in patch ? patch.legacyKeyboardPreferences : patch;
      setUser(current => current?.id === saved.id ? {
        ...current,
        ...(fields.keyboardShortcuts !== undefined ? {keyboardShortcuts: saved.keyboardShortcuts} : {}),
        ...(fields.increasedContrast !== undefined ? {increasedContrast: saved.increasedContrast} : {}),
      } : current);
      return true;
    }, (cause: unknown) => {
      setError(codeOf(cause));
      throw cause;
    });
  }, [setUser, userId]);

  const change = useCallback((key: keyof Preferences, value: boolean) => {
    if (!userId) {
      setVisitor(current => ({...current, [key]: value}));
      return;
    }
    const choice = {userId, value};
    setPending(current => ({...current, [key]: choice}));
    void save({[fields[key]]: value}).catch(() => undefined).finally(() => {
      setPending(current => current[key] === choice ? {...current, [key]: undefined} : current);
    });
  }, [userId, save]);
  const settings = useMemo(() => ({preferences, change, error}), [preferences, change, error]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (preferences.contrast) root.dataset.contrast = 'more';
    else delete root.dataset.contrast;
    return () => {delete root.dataset.contrast;};
  }, [preferences.contrast]);

  useEffect(() => {
    if (!userId) return;
    const legacy = readLegacy(userId);
    if (!legacy) return;
    const parsed = legacyKeyboardPreferencesSchema.safeParse(legacy);
    if (!parsed.success) {
      forgetLegacy(userId);
      return;
    }
    void save({legacyKeyboardPreferences: parsed.data}).then(saved => {
      if (saved) forgetLegacy(userId);
    }, () => undefined);
  }, [userId, save]);

  useEffect(() => {
    let prefix = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    function clear() {
      prefix = '';
      clearTimeout(timer);
    }
    function handle(event: KeyboardEvent) {
      const key = shortcut(event);
      if (!key || event.defaultPrevented || event.repeat || event.isComposing ||
        event.composedPath().some(node => node instanceof Element && node.matches(interactiveInput)) ||
        document.querySelector('dialog[open],[aria-modal="true"]')) {
        clear();
        return;
      }
      if (!preferences.enabled && !usesModifier(key)) return;

      const commands = registry.snapshot();
      const combination = prefix ? prefix + ' ' + key : key;
      clear();
      const command = commands.find(entry => entry.keys === combination);
      if (combination === key && commands.some(entry => entry.keys?.startsWith(key + ' '))) {
        event.preventDefault();
        prefix = key;
        const path = window.location.href;
        timer = setTimeout(() => {
          clear();
          if (command && path === window.location.href)
            registry.snapshot().find(entry => entry.id === command.id && entry.keys === key)?.run();
        }, 1500);
      } else if (command) {
        event.preventDefault();
        command.run();
      }
    }
    window.addEventListener('keydown', handle);
    document.addEventListener('focusin', clear);
    document.addEventListener('pointerdown', clear);
    window.addEventListener('blur', clear);
    return () => {
      clear();
      window.removeEventListener('keydown', handle);
      document.removeEventListener('focusin', clear);
      document.removeEventListener('pointerdown', clear);
      window.removeEventListener('blur', clear);
    };
  }, [registry, preferences.enabled]);

  return <Registry.Provider value={registry}>
    <PreferencesContext.Provider value={settings}>{children}</PreferencesContext.Provider>
  </Registry.Provider>;
}
