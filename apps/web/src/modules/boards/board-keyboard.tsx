import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { issueKeySchema, type BoardIssue, type Issue, type IssueScreens } from '@taskcup/shared';
import { get } from '../../client';
import { useText } from '../../i18n';
import { issuePage, issuePath } from '../issues/api';
import { IssueCard } from '../issues/Card';
import { useDeferredCommand, useKeyboardCommand } from '../keyboard/commands';
import { issueEditorAccess } from '../screens/issue-ui';
import type { BoardCardScope } from './board-access';

export function RankMoveStatus({rejected}: {rejected: boolean}) {
  const {t} = useText();
  return <p role="status" className={rejected ? 'notice' : 'sr-only'}>{rejected && t('boards.rankMovePending')}</p>;
}

type Presentation = 'collapsed' | 'contrast' | 'normal';
const nextPresentation = (current?: Presentation): Presentation =>
  current === 'collapsed' ? 'contrast' : current === 'contrast' ? 'normal' : 'collapsed';
const presentationLabels = {
  collapsed: 'boards.presentationCollapsed', contrast: 'boards.presentationContrast', normal: 'boards.presentationNormal',
} as const;

export function usePresentationMode() {
  const {t} = useText();
  const [mode, setMode] = useState<Presentation>();
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (mode && mode !== 'normal') root.dataset.presentation = mode;
    else delete root.dataset.presentation;
    return () => {delete root.dataset.presentation;};
  }, [mode]);
  useKeyboardCommand({
    id: 'board-presentation', label: t('keyboard.catalog.presentation'), keys: 'z', group: 'navigation', hideInPalette: true,
    run: () => setMode(nextPresentation),
  });
  return <span role="status" className="sr-only">{mode && t(presentationLabels[mode])}</span>;
}

export function usePanelKey() {
  const [search, setSearch] = useSearchParams();
  const parsed = issueKeySchema.safeParse(search.get('selectedIssue'));
  const key = parsed.success ? parsed.data : undefined;
  function show(next?: string) {
    setSearch(values => {
      const updated = new URLSearchParams(values);
      if (next) updated.set('selectedIssue', next);
      else updated.delete('selectedIssue');
      return updated;
    }, {replace: true});
  }
  return [key, show] as const;
}

type CardKeyboard = {
  grid: RefObject<HTMLDivElement | null>;
  shown: readonly BoardIssue[];
  available: boolean;
  cardScope: BoardCardScope;
  archived: boolean;
  canMove: (issue: BoardIssue) => boolean;
  send: (issue: BoardIssue, edge: 'top' | 'bottom') => void;
};

export function useBoardCardKeyboard({grid, shown, available, cardScope, archived, canMove, send}: CardKeyboard) {
  const {t} = useText();
  const navigate = useNavigate();
  const deferred = useDeferredCommand();
  const [panelKey, showPanel] = usePanelKey();
  const [cursor, setCursor] = useState<string>();
  const selected = shown.find(issue => issue.id === cursor) ?? (panelKey ? shown.find(issue => issue.key === panelKey) : undefined);
  const panel = useRef<HTMLElement>(null);
  const openedFrom = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!panelKey || (openedFrom.current && openedFrom.current !== panelKey)) deferred.cancel();
    if (panelKey && !openedFrom.current) panel.current?.focus();
    openedFrom.current = panelKey;
  }, [panelKey, deferred]);

  function cardLink(id: string) {
    return grid.current?.querySelector<HTMLAnchorElement>('[data-board-card="' + CSS.escape(id) + '"] [data-board-card-link]');
  }

  const focusedControl = useRef<HTMLElement | null>(null);
  useEffect(() => {
    function track(event: FocusEvent) {
      focusedControl.current = event.target instanceof HTMLElement && grid.current?.contains(event.target) &&
        event.target.closest('[data-board-card]') ? event.target : null;
    }
    document.addEventListener('focusin', track);
    return () => document.removeEventListener('focusin', track);
  }, [grid]);
  useLayoutEffect(() => {
    if (cursor && focusedControl.current && !focusedControl.current.isConnected && document.activeElement === document.body)
      cardLink(cursor)?.focus();
  });

  function select(id: string) {
    setCursor(id);
    const issue = shown.find(entry => entry.id === id);
    if (panelKey && issue && issue.key !== panelKey) showPanel(issue.key);
  }

  function step(offset: -1 | 1) {
    const column = document.activeElement?.closest<HTMLElement>('[data-board-column]')?.dataset.boardColumn;
    const links = Array.from(grid.current?.querySelectorAll<HTMLAnchorElement>('[data-board-card-link]') ?? [])
      .filter(link => !column || link.closest<HTMLElement>('[data-board-column]')?.dataset.boardColumn === column);
    const focused = document.activeElement?.closest('[data-board-card]');
    const anchor = focused ?? (selected ? cardLink(selected.id)?.closest('[data-board-card]') : undefined);
    const current = links.findIndex(link => anchor?.contains(link));
    links[current < 0 ? (offset > 0 ? 0 : links.length - 1) : current + offset]?.focus();
  }

  function close() {
    showPanel(undefined);
    const id = selected?.id;
    window.requestAnimationFrame(() => {if (id) cardLink(id)?.focus();});
  }

  function act(command: string) {
    if (!selected) return;
    showPanel(selected.key);
    deferred.run(command);
  }

  useAgilePanelEscape(panelKey, close);

  const card = available && !panelKey ? selected : undefined;
  const editRequest = useRef<object>(undefined);
  useLayoutEffect(() => () => {editRequest.current = undefined;}, [card?.key]);

  async function edit(mode: 'edit' | 'assign') {
    if (!card) return;
    const request = {};
    editRequest.current = request;
    const path = issuePath(card.key);
    try {
      const [issue, screens] = await Promise.all([
        get<Issue>(path, {background: true}),
        get<IssueScreens>(path + '/screens', {background: true}),
      ]);
      if (editRequest.current !== request) return;
      const {canAssign, showEdit} = issueEditorAccess(issue, screens);
      if (mode === 'edit' ? showEdit : canAssign) act(mode + '-issue');
    } catch {
      // An unavailable issue or screen does not open the editor.
    }
  }

  const allows = (action: 'issue.edit' | 'issue.assign' | 'issue.comment' | 'permissions.security') => !!card && !archived && cardScope.allows(action, card);
  const command = (id: string, keys: string, label: Parameters<typeof t>[0], enabled: boolean, run: () => void) =>
    enabled ? {id, keys, label: t(label), group: 'navigation' as const, hideInPalette: true, run} : undefined;
  useKeyboardCommand(command('board-next-card', 'j', 'keyboard.catalog.nextCard', available && shown.length > 0, () => step(1)));
  useKeyboardCommand(command('board-previous-card', 'k', 'keyboard.catalog.previousCard', available && shown.length > 0, () => step(-1)));
  useKeyboardCommand(command('board-card-open', 'o', 'keyboard.catalog.openCard', !!card, () => {
    if (card) void navigate(issuePage(card.key));
  }));
  useKeyboardCommand(command('board-card-edit', 'e', 'keyboard.catalog.edit',
    allows('issue.edit') || allows('issue.assign') || allows('permissions.security'), () => void edit('edit')));
  useKeyboardCommand(command('board-card-assign', 'a', 'keyboard.catalog.assign', allows('issue.assign'), () => void edit('assign')));
  useKeyboardCommand(command('board-card-assign-self', 'i', 'keyboard.catalog.assignToMe', allows('issue.assign'), () => act('assign-issue-self')));
  useKeyboardCommand(command('board-card-comment', 'm', 'keyboard.catalog.comment', allows('issue.comment'), () => act('comment-issue')));
  useKeyboardCommand(command('board-card-operations', '.', 'keyboard.catalog.operations', !!card, () => act('show-operations')));
  useKeyboardCommand(command('board-card-details', 't', 'keyboard.catalog.details', available && (!!selected || !!panelKey), () => {
    if (panelKey) close();
    else if (selected) showPanel(selected.key);
  }));
  const movable = available && !!selected && canMove(selected);
  useKeyboardCommand(command('board-send-top', 's t', 'keyboard.catalog.columnTop', movable, () => {if (selected) send(selected, 'top');}));
  useKeyboardCommand(command('board-send-bottom', 's b', 'keyboard.catalog.columnBottom', movable, () => {if (selected) send(selected, 'bottom');}));

  return {panelKey, panel, select, close, dismiss: () => showPanel(undefined), selectedId: selected?.id};
}

export function useAgilePanelEscape(panelKey: string | undefined, close: () => void) {
  useEffect(() => {
    if (!panelKey) return;
    function escape(event: KeyboardEvent) {
      const target = event.target;
      const typing = target instanceof Element && target.closest('input,textarea,select,[contenteditable="true"]');
      if (event.key === 'Escape' && !event.defaultPrevented && !typing && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        close();
      }
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  });
}

export function AgileIssuePanel({issueKey, panel, close, changed}: {
  issueKey: string;
  panel: RefObject<HTMLElement | null>;
  close: () => void;
  changed: (id: string) => void;
}) {
  const {t} = useText();
  return <aside ref={panel} role="dialog" tabIndex={-1} className="issue-side-panel agile-issue-panel"
    aria-label={t('issues.issuePanel', {key: issueKey})}>
    <IssueCard key={issueKey} issueKey={issueKey} compact close={close} changed={changed} />
  </aside>;
}
