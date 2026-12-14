import { useState, type FormEvent, type ReactNode } from 'react';
import type { Board, BoardEpic, CreateSprint, Sprint } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Notice } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { useTask } from '../../ui/hooks';
import { IssueDialog, More } from '../issues/common';
import { completeSprint, createSprint, deleteSprint, startSprint, updateSprint } from './api';
import { MovePosition, useMovePositions } from './MovePosition';
import type { BacklogAnchors, BacklogDestination, BacklogSection } from './backlog-operations';

function text(data: FormData, name: string) {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
}

function FormButtons({busy, close, children}: {busy?: boolean; close: () => void; children: ReactNode}) {
  const {t} = useText();
  return (
    <div className="button-row backlog-dialog-actions">
      <button type="button" className="btn" onClick={close}>{t('issues.cancel')}</button>
      <button type="submit" className="btn primary" disabled={busy}>{children}</button>
    </div>
  );
}

export function SprintEditor({boardId, sprint, close, refresh}: {
  boardId: string;
  sprint?: Sprint;
  close: () => void;
  refresh: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const title = t(sprint ? 'boards.backlog.editSprint' : 'boards.backlog.newSprint');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const fields: CreateSprint = {
      name: text(data, 'name'),
      goal: text(data, 'goal'),
      startDate: text(data, 'start') || null,
      endDate: text(data, 'end') || null,
    };
    if (task.busy) return;
    void task.run(async () => {
      if (sprint) await updateSprint(boardId, sprint.id, fields);
      else await createSprint(boardId, fields);
      close();
      refresh();
    });
  }
  return (
    <IssueDialog title={title} close={close}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <Input autoFocus label={t('boards.backlog.sprintName')} name="name"
          defaultValue={sprint?.name} required maxLength={120} />
        <Field label={t('boards.backlog.sprintGoal')}>
          <textarea name="goal" rows={3} maxLength={4000} defaultValue={sprint?.goal} />
        </Field>
        <div className="field-row">
          <DateInput label={t('boards.backlog.startDate')} name="start" defaultValue={sprint?.startDate ?? ''} />
          <DateInput label={t('boards.backlog.endDate')} name="end" defaultValue={sprint?.endDate ?? ''} />
        </div>
        <Notice error={task.error} />
        <FormButtons busy={task.busy} close={close}>{sprint ? t('issues.save') : title}</FormButtons>
      </form>
    </IssueDialog>
  );
}

const weeks = [1, 2, 3, 4] as const;

function sprintEnd(start: string, duration: number) {
  const date = new Date(start);
  if (!Number.isFinite(date.getTime())) return '';
  date.setUTCDate(date.getUTCDate() + duration * 7 - 1);
  return date.toISOString().slice(0, 10);
}

function todayIn(timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', {year: 'numeric', month: '2-digit', day: '2-digit', timeZone})
    .formatToParts(new Date());
  const part = (kind: Intl.DateTimeFormatPartTypes) => parts.find(({type}) => type === kind)?.value;
  return [part('year'), part('month'), part('day')].join('-');
}

export function SprintActivation({boardId, sprint, close, refresh}: {
  boardId: string;
  sprint: Sprint;
  close: () => void;
  refresh: () => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const task = useTask();
  const title = t('boards.backlog.startSprint');
  const [start, setStart] = useState(() => sprint.startDate ?? todayIn(user?.timeZone ?? 'UTC'));
  const [end, setEnd] = useState(() => sprint.endDate ?? sprintEnd(start, 2));
  const [duration, setDuration] = useState<number | 'custom'>(() =>
    weeks.find((option) => sprintEnd(start, option) === end) ?? 'custom');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      await startSprint(boardId, sprint.id, {
        name: text(data, 'name'), goal: text(data, 'goal'), startDate: start, endDate: end,
      });
      close();
      refresh();
    });
  }
  return (
    <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <Input autoFocus label={t('boards.backlog.sprintName')} name="name" defaultValue={sprint.name} required maxLength={120} />
        <Field label={t('boards.backlog.duration')}>
          <select value={duration} onChange={(event) => {
            const value = event.target.value;
            if (value === 'custom') setDuration(value);
            else {
              const option = Number(value);
              setDuration(option);
              setEnd(sprintEnd(start, option));
            }
          }}>
            {weeks.map((option) => <option key={option} value={option}>{t(`boards.backlog.weeks.${option}`)}</option>)}
            <option value="custom">{t('boards.backlog.customDuration')}</option>
          </select>
        </Field>
        <div className="field-row">
          <DateInput label={t('boards.backlog.startDate')} required value={start}
            onValueChange={(value) => {
              setStart(value);
              if (duration !== 'custom') setEnd(sprintEnd(value, duration));
            }} />
          <DateInput label={t('boards.backlog.endDate')} required min={start || undefined} value={end}
            onValueChange={(value) => {setEnd(value); setDuration('custom');}} />
        </div>
        <Field label={t('boards.backlog.sprintGoal')}>
          <textarea name="goal" rows={3} maxLength={4000} defaultValue={sprint.goal} />
        </Field>
        <Notice error={task.error} />
        <FormButtons busy={task.busy} close={() => {if (!task.busy) close();}}>{title}</FormButtons>
      </form>
    </IssueDialog>
  );
}

export function SprintCompletion({boardId, sprint, planned, close, refresh}: {
  boardId: string;
  sprint: Sprint;
  planned: Sprint[];
  close: () => void;
  refresh: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextSprintId = text(new FormData(event.currentTarget), 'nextSprintId') || null;
    if (task.busy) return;
    void task.run(async () => {
      await completeSprint(boardId, sprint.id, nextSprintId);
      close();
      refresh();
    });
  }
  return (
    <IssueDialog title={t('boards.backlog.completeSprint')} close={close}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <p>{t('boards.backlog.completeDescription', {name: sprint.name})}</p>
        <Field label={t('boards.backlog.incompleteDestination')}>
          <select name="nextSprintId" defaultValue="">
            <option value="">{t('boards.backlog.title')}</option>
            {planned.map(({id, name}) => <option value={id} key={id}>{name}</option>)}
          </select>
        </Field>
        <Notice error={task.error} />
        <FormButtons busy={task.busy} close={close}>{t('boards.backlog.completeSprint')}</FormButtons>
      </form>
    </IssueDialog>
  );
}

export function SprintDeletion({boardId, sprint, close, deleted}: {
  boardId: string; sprint: Sprint; close: () => void; deleted: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  return (
    <IssueDialog title={t('boards.composition.deleteSprint')} close={() => {if (!task.busy) close();}}>
      <div className="stack">
        <p>{t('boards.composition.deleteSprintBody', {name:sprint.name})}</p>
        <Notice error={task.error} />
        <div className="button-row board-dialog-actions">
          <button type="button" className="btn" data-initial-focus disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
          <button type="button" className="btn board-danger" disabled={task.busy} onClick={() => {
            void task.run(async () => {
              await deleteSprint(boardId, sprint.id);
              close();
              deleted();
            });
          }}>{t('boards.composition.deleteSprint')}</button>
        </div>
      </div>
    </IssueDialog>
  );
}

export function BacklogMoveDialog({board, destinations, ids, revision, onMove, close}: {
  board: Board;
  destinations: BacklogDestination[];
  ids: string[];
  revision: number;
  onMove: (target: BacklogSection, anchors: BacklogAnchors) => void;
  close: () => void;
}) {
  const {t} = useText();
  const [destination, setDestination] = useState('');
  const [position, setPosition] = useState('bottom');
  const target = destinations.find(({section}) => (section.id ?? 'backlog') === destination)?.section;
  const backlog = target?.kind !== 'column' || board.columns.some(column => column.id === target.id && column.backlog);
  const choices = useMovePositions(target ? board.id : null, {
    view: backlog ? 'backlog' : 'board',
    columnId: !backlog && target?.kind === 'column' ? target.id : undefined,
    sprintId: target?.kind === 'sprint' ? target.id ?? undefined : undefined,
  }, revision, ids, position);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (target && choices.placement) onMove(target, choices.placement);
  }
  return (
    <IssueDialog title={t('boards.backlog.moveTitle')} close={close}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <Field label={t('boards.backlog.moveDestination')}>
          <select name="destination" required data-initial-focus value={destination}
            onChange={event => {setDestination(event.target.value); setPosition('bottom');}}>
            <option value="" disabled>{t('boards.backlog.chooseDestination')}</option>
            {destinations.map(({section, name}) => (
              <option key={section.id ?? 'backlog'} value={section.id ?? 'backlog'}>{name}</option>
            ))}
          </select>
        </Field>
        {target && <MovePosition backlog value={position} choose={event => setPosition(event.target.value)} choices={choices} />}
        <FormButtons close={close} busy={!target || !choices.placement}>{t('boards.backlog.move')}</FormButtons>
      </form>
    </IssueDialog>
  );
}

export function BacklogEpicDialog({epics, onAssign, close}: {
  epics: {items: BoardEpic[]; hasMore: boolean; busy: boolean; more: () => void};
  onAssign: (epic: BoardEpic | null) => void;
  close: () => void;
}) {
  const {t} = useText();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text(new FormData(event.currentTarget), 'epic');
    const epic = value ? epics.items.find(({id}) => id === value) : null;
    if (epic !== undefined) onAssign(epic);
  }
  return (
    <IssueDialog title={t('boards.backlog.assignEpic')} close={close}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <Field label={t('boards.backlog.epicDestination')}>
          <select name="epic">
            <option value="">{t('boards.backlog.noEpic')}</option>
            {epics.items.map(({id, key, title, epicName}) => (
              <option key={id} value={id}>{t('boards.backlog.epicOption', {key, title: epicName ?? title})}</option>
            ))}
          </select>
        </Field>
        {epics.hasMore && <More busy={epics.busy} more={epics.more} />}
        <FormButtons close={close}>{t('boards.backlog.assignEpic')}</FormButtons>
      </form>
    </IssueDialog>
  );
}
