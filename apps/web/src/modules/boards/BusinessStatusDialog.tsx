import type {FormEvent} from 'react';
import {addBoardStatusSchema, type Board} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {issueFormText} from '../issues/api';
import {IssueDialog} from '../issues/common';
import {addBoardStatus} from './api';

const categories = ['todo', 'in_progress', 'done'] as const;

export function BusinessStatusDialog({board, close, saved}: {board: Board; close: () => void; saved: (board: Board) => void}) {
  const {t} = useText();
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const input = addBoardStatusSchema.parse({version: board.version, name: issueFormText(data, 'name'), category: data.get('category')});
      saved(await addBoardStatus(board.id, input));
      close();
    });
  }
  return <IssueDialog title={t('boards.addStatus')} close={() => {if (!task.busy) close();}}>
    <form className="stack board-dialog-content" onSubmit={submit}>
      <Input name="name" label={t('boards.settingsColumnName')} maxLength={120} required data-initial-focus />
      <Field label={t('boards.statusCategory')}>
        <select name="category" defaultValue="todo">
          {categories.map(category => <option key={category} value={category}>{t(`boards.statusCategory.${category}`)}</option>)}
        </select>
      </Field>
      <Notice error={task.error} />
      <div className="button-row board-dialog-actions">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('boards.addStatus')}</button>
      </div>
    </form>
  </IssueDialog>;
}
