import { useId } from 'react';
import { useLocation, useNavigate, type LinkProps } from 'react-router-dom';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { useKeyboardCommand } from '../keyboard/commands';
import { issuePage } from './api';

type BrowseSource = {id: string; userId: string; keys: readonly string[]};
// Keep the most recent result set in this tab. The browser history entry stores only its identifier.
let browseSource: BrowseSource | undefined;

export function useIssueNavigation(available: boolean, move: (offset: -1 | 1) => void) {
  const {t} = useText();
  useKeyboardCommand(available ? {
    id: 'next-issue', label: t('issues.nextIssue'), keys: 'j', group: 'navigation', run: () => move(1),
  } : undefined);
  useKeyboardCommand(available ? {
    id: 'previous-issue', label: t('issues.previousIssue'), keys: 'k', group: 'navigation', run: () => move(-1),
  } : undefined);
}

export function useIssueBrowseLink(items: readonly {key: string}[]): Pick<LinkProps, 'state' | 'onClick'> {
  const {user} = useSession();
  const id = useId();
  return {
    state: {issueBrowseSource: id},
    onClick: event => {
      if (user && !event.defaultPrevented && event.button === 0 &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
        browseSource = {id, userId: user.id, keys: items.map(item => item.key)};
      }
    },
  };
}

export function useIssueBrowseNavigation(key: string | undefined) {
  const {t} = useText();
  const {user} = useSession();
  const {state: locationState} = useLocation();
  const navigate = useNavigate();
  const state: unknown = locationState;
  const id = state && typeof state === 'object' && 'issueBrowseSource' in state ? state.issueBrowseSource : undefined;
  const source = browseSource && browseSource.id === id && browseSource.userId === user?.id ? browseSource : undefined;
  const index = key ? source?.keys.indexOf(key.toUpperCase()) ?? -1 : -1;
  useIssueNavigation(index !== -1, offset => {
    const next = source?.keys[index + offset];
    if (next) void navigate(issuePage(next), {state: {issueBrowseSource: id}, replace: true});
  });
  useKeyboardCommand(index !== -1 ? {
    id: 'back-to-issue-results', label: t('issues.backToResults'), keys: 'u', group: 'navigation',
    run: () => void navigate(-1),
  } : undefined);
}
