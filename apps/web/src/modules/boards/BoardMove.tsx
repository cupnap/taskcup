import { useRef, useState, type ComponentType } from 'react';
import type { Board, BoardIssue, BoardMove, BoardTransitionSnapshot, IssuePatch, IssueStatus } from '@taskcup/shared';
import { RequestError } from '../../client';
import { useText } from '../../i18n';
import { codeOf } from '../../ui/hooks';
import { IssueDialog, IssueStatusPill } from '../issues/common';
import { moveBoardIssues } from './api';

export type BoardTransitionFieldsProps = {
  board: Board;
  move: BoardMove;
  error: RequestError;
  submit: (fields: IssuePatch, transition: BoardTransitionSnapshot) => Promise<void>;
  close: () => void;
};

export type BoardTransitionFields = {
  supports: (error: RequestError) => boolean;
  Component: ComponentType<BoardTransitionFieldsProps>;
};

// Workflow features can contribute fields without changing the board move flow.
const screens = Object.values(import.meta.glob<{default: BoardTransitionFields}>(
  '../*/board-transition-fields.tsx', {eager: true},
)).map(({default: screen}) => screen);

type Prompt =
  | {move: BoardMove; statuses: IssueStatus[]}
  | {move: BoardMove; error: RequestError; screen?: BoardTransitionFields};

type MoveHandlers = {
  optimistic?: (move: BoardMove) => void;
  commit?: (items: BoardIssue[], move: BoardMove) => void | Promise<void>;
  rollback?: () => void;
  refresh: () => void;
  afterMove?: () => void;
};

export function useBoardMove(board: Board, handlers: MoveHandlers) {
  const {t} = useText();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [prompt, setPrompt] = useState<Prompt>();
  const busy = useRef(false);
  const close = () => {
    if (!busy.current) setPrompt(undefined);
  };

  async function run(move: BoardMove, submittingScreen = false) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(undefined);
    handlers.optimistic?.(move);
    try {
      const result = await moveBoardIssues(board.id, move);
      if (result.kind === 'chooseTransition') {
        handlers.rollback?.();
        setPrompt({move, statuses: result.statuses});
      } else {
        await handlers.commit?.(result.items, move);
        setPrompt(undefined);
        (handlers.afterMove ?? handlers.refresh)();
      }
    } catch (cause) {
      handlers.rollback?.();
      if (submittingScreen) throw cause;
      const code = codeOf(cause);
      const failure = cause instanceof RequestError ? cause : undefined;
      const screen = failure && screens.find((entry) => entry.supports(failure));
      const details = failure?.details;
      const inferred = details && typeof details === 'object' && 'statusId' in details ? details.statusId : undefined;
      const statusId = move.statusId ?? (typeof inferred === 'string' ? inferred : undefined);
      if (failure && statusId && screen) {
        setPrompt({move: {...move, statusId}, error: failure, screen});
      } else {
        setError(code);
        setPrompt(undefined);
        if (code === 'BOARD_VERSION_CONFLICT' || code === 'BOARD_RANK_STALE' || code === 'RANK_ANCHORS_CHANGED' || code === 'SPRINT_COMPLETED' || code === 'NOT_FOUND')
          handlers.refresh();
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const Screen = prompt && 'error' in prompt ? prompt.screen?.Component : undefined;
  const dialog = prompt && 'statuses' in prompt ? (
    <IssueDialog close={close} title={t('boards.viewChooseStatus')}>
      <div className="board-dialog-content">
        <p className="muted">{t('boards.viewChooseStatusDescription')}</p>
        <div className="board-transition-options">
          {prompt.statuses.map((status) => (
            <button key={status.id} className="btn" type="button" disabled={pending}
              onClick={() => {void run({...prompt.move, statusId: status.id});}}>
              <IssueStatusPill status={status} />
            </button>
          ))}
        </div>
      </div>
    </IssueDialog>
  ) : prompt && 'error' in prompt && Screen ? (
    <Screen board={board} move={prompt.move} error={prompt.error} close={close}
      submit={(fields, transition) => run({...prompt.move, fields, transition}, true)} />
  ) : null;
  return {run, pending, isPending: () => busy.current, error, dialog, clearError: () => setError(undefined)};
}
