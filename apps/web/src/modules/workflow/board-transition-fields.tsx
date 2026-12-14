import {useState} from 'react';
import {boardTransitionSnapshotSchema, type Issue, type IssueTransition, type BoardTransitionSnapshot} from '@taskcup/shared';
import {RequestError} from '../../client';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import type { BoardTransitionFields, BoardTransitionFieldsProps } from '../boards/BoardMove';
import { issuePath } from '../issues/api';
import { IssueDialog } from '../issues/common';
import { TransitionDialog } from './issue-extensions';

function issueKey(error: RequestError) {
  const {details} = error;
  return details && typeof details === 'object' && 'issueKey' in details && typeof details.issueKey === 'string'
    ? details.issueKey : undefined;
}

function BoardScreen({error, submit, close}: BoardTransitionFieldsProps) {
  const {t} = useText();
  const [conflict, setConflict] = useState<{statusName?: string; retry?: BoardTransitionSnapshot}>();
  const key = issueKey(error);
  const path = key ? issuePath(key) : null;
  const current = useResource<Issue>(path);
  const details = error.details as {destination?: IssueTransition; transition?: unknown};
  const status = details.destination;
  const snapshot = boardTransitionSnapshotSchema.safeParse(details.transition);
  if (current.data && status?.screen && snapshot.success) {
    const issue = current.data;
    return <TransitionDialog issue={issue} status={status} screen={status.screen} close={close}
      context={<p className="wf-transition-issue"><strong>{issue.key}</strong> {issue.title}</p>}
      renderError={(code) => code === 'BOARD_CARD_MOVED' && conflict?.statusName
        ? <p role="alert" className="notice error">{t('boards.viewCardMoved', {status: conflict.statusName})}</p>
        : null}
      save={async (fields) => {
        try {
          await submit(fields, conflict?.retry ?? snapshot.data);
        } catch (cause) {
          if (cause instanceof RequestError && cause.code === 'BOARD_CARD_MOVED' && cause.details) {
            const {statusName, retry} = cause.details as {statusName?: string; retry?: unknown};
            setConflict({statusName, retry: boardTransitionSnapshotSchema.safeParse(retry).data});
          }
          throw cause;
        }
      }} />;
  }
  const problem = current.error ?? (!status?.screen || !snapshot.success ? 'ISSUE_TRANSITION_UNAVAILABLE' : undefined);
  return <IssueDialog title={t('boards.viewTransitionFields')} close={close}>
    <div className="board-dialog-content">{problem ? <Notice error={problem} /> : <Loading />}</div>
  </IssueDialog>;
}

export default {
  supports: (error) => error.code === 'WORKFLOW_REQUIRED_FIELD' && !!issueKey(error),
  Component: BoardScreen,
} satisfies BoardTransitionFields;
