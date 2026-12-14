import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import type {BoardInlineIssueResult, NewIssue} from '@taskcup/shared';
import {RequestError} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {createIssue, issuePage, useIssueOptions} from '../issues/api';
import {openIssueCreator} from '../issues/create-request';
import './inline-create.css';

export function InlineIssueCreate({projectId, submit, created}: {
  projectId: string;
  submit?: (issue: NewIssue) => Promise<BoardInlineIssueResult>;
  created?: (issue: BoardInlineIssueResult) => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [result, setResult] = useState<BoardInlineIssueResult>();
  const [typeId, setTypeId] = useState('');
  const options = useIssueOptions(open ? projectId : undefined);
  const choices = options.data?.types.filter(type => !type.subtask) ?? [];
  const type = choices.find(type => type.id === typeId) ?? choices.find(type => type.isDefault);
  const task = useTask();
  const text = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreTrigger = useRef(false);
  useEffect(() => {
    if (open) text.current?.focus();
    else if (restoreTrigger.current) {
      restoreTrigger.current = false;
      trigger.current?.focus();
    }
  }, [open]);

  if (!user || user.anonymous) return null;
  function close() {
    task.clear();
    restoreTrigger.current = true;
    setOpen(false);
  }
  function complete(issue: BoardInlineIssueResult) {
    setTitle('');
    setResult(issue);
    created?.(issue);
    requestAnimationFrame(() => text.current?.focus());
  }
  function openDetails() {
    task.clear();
    openIssueCreator({projectId, title, type, submit, created: complete});
  }

  return <div className="views-inline-create">
    {open ? <form className="views-inline-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy || !title.trim()) return;
      setResult(undefined);
      void task.run(async () => {
        try {
          const fields = {title, typeId: type?.id};
          complete(await (submit ? submit(fields) : createIssue(projectId, fields)));
        } catch (error) {
          if (error instanceof RequestError && error.code === 'SCREEN_FIELD_REQUIRED') openDetails();
          else throw error;
        }
      });
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !task.busy) {
        event.stopPropagation();
        close();
      }
    }}>
      <input ref={text} value={title} required maxLength={255} disabled={task.busy}
        aria-label={t('views-list.placeholder')} placeholder={t('views-list.placeholder')}
        onChange={event => setTitle(event.target.value)} />
      {choices.length > 1 && <select aria-label={t('issues.field.type')} value={type?.id ?? ''}
        disabled={task.busy} onChange={event => setTypeId(event.target.value)}>
        {!type && <option value="">{t('views-list.defaultType')}</option>}
        {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
      </select>}
      <div className="views-inline-actions">
        <button type="submit" disabled={task.busy || !title.trim()} className="btn primary">{t('issues.create')}</button>
        <button type="button" className="text-btn" disabled={task.busy} onClick={openDetails}>{t('views-list.details')}</button>
        <button type="button" className="icon-btn" disabled={task.busy} onClick={close} aria-label={t('issues.cancel')}>
          <Icon name="close" />
        </button>
      </div>
    </form> : <button ref={trigger} type="button" className="btn views-inline-trigger" onClick={() => setOpen(true)}>
      <Icon name="plus" />{t('views-list.create')}
    </button>}
    <Notice error={task.error} />
    {result && <div className="views-inline-confirmation" role="status">
      {'hiddenBySecurity' in result ? t('issues.createdHidden', {key: result.key}) :
        <Link to={issuePage(result.key)}>{t(result.outsideBoard ? 'views-list.outsideBoard' : 'views-list.created', {key: result.key})}</Link>}
    </div>}
  </div>;
}
