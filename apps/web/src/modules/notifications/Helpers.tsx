import {useId, useLayoutEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {
  isReleaseNotification, isSprintNotification, notificationKinds, screenCoreFields, type FieldHelperResult,
  type IssueSearchResult, type NotificationCustomEvent, type NotificationHelperResult, type Worklog,
} from '@taskcup/shared';
import {get} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {issuePath} from '../issues/api';
import {IssuePicker, More} from '../issues/common';
import {adminPath, PickEntry, type Named} from '../permissions/controls';
import {screenFieldLabels} from '../screens/issue-ui';
import {customEventCatalogPath} from './CustomEvents';
import './helpers.css';

const path = '/admin/helpers';
const builtInEvents = notificationKinds.filter(kind => !isSprintNotification(kind) && !isReleaseNotification(kind));
const worklogEvents = new Set(['worklogCreated', 'worklogUpdated', 'worklogDeleted']);

function useAnswerFocus(answer: NotificationHelperResult | FieldHelperResult | undefined) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (answer) heading.current?.focus();
  }, [answer]);
  return heading;
}

export function AdminHelper({kind}: {kind: 'notifications' | 'fields'}) {
  const {t} = useText();
  const {user} = useSession();
  const notices = kind === 'notifications';
  if (!user?.actions?.includes(notices ? 'notification.admin' : 'customfields.global')) return <Notice error="FORBIDDEN" />;
  return (
    <section className="notification-helper stack">
      <header>
        <Title title={t(notices ? 'notifications.notificationHelper' : 'notifications.fieldHelper')} />
        <p>{t(notices ? 'notifications.helper.notificationIntro' : 'notifications.helper.fieldIntro')}</p>
      </header>
      {notices ? <NotificationHelper /> : <FieldHelper />}
    </section>
  );
}

function NotificationHelper() {
  const {t, date, lookup} = useText();
  const task = useTask();
  const [issue, selectIssue] = useState<IssueSearchResult | null>(null);
  const [recipient, selectRecipient] = useState<Named>();
  const [actor, selectActor] = useState<Named>();
  const [event, selectEvent] = useState('updated');
  const [mentioned, setMentioned] = useState(false);
  const [worklogId, selectWorklog] = useState('');
  const [answer, setAnswer] = useState<NotificationHelperResult>();
  const focus = useAnswerFocus(answer);
  const issueControl = useRef<HTMLDivElement>(null);
  const recipientControl = useRef<HTMLDivElement>(null);
  const title = useId();
  const customEvents = usePages<NotificationCustomEvent>(customEventCatalogPath);
  const needsWorklog = worklogEvents.has(event);
  const worklogs = usePages<Worklog>(issue && needsWorklog ? issuePath(issue.key) + '/worklogs' : null);
  const reset = () => {setAnswer(undefined); task.clear();};
  return <>
    <form className="notification-helper-panel" onSubmit={eventSubmit => {
      eventSubmit.preventDefault();
      if (!issue || !recipient?.id) return;
      const query = new URLSearchParams({issueKey: issue.key, userId: recipient.id, event});
      if (actor?.id) query.set('actorId', actor.id);
      if (event === 'mentioned' && mentioned) query.set('mentioned', 'true');
      if (needsWorklog && worklogId) {
        if (worklogId === 'public') query.set('publicWorklog', 'true');
        else query.set('worklogId', worklogId);
      }
      setAnswer(undefined);
      void task.run(async () => {
        const data = await get<NotificationHelperResult>(path + '/notifications?' + query);
        setAnswer(data);
      });
    }}>
      <fieldset className="notification-helper-form" disabled={task.busy}>
        <div ref={issueControl}><IssuePicker label={t('notifications.helper.issue')} value={issue} onChange={value => {
          selectIssue(value); selectWorklog(''); reset();
          requestAnimationFrame(() => (value ? recipientControl : issueControl).current?.querySelector('input')?.focus());
        }} /></div>
        <div ref={recipientControl}><PickEntry path={adminPath + '/accounts'} label={t('notifications.helper.recipient')} value={recipient?.id ?? ''}
          initial={recipient} onChange={value => {selectRecipient(value); reset();}} /></div>
        <div className="notification-helper-choice">
          <Field label={t('notifications.event')}>
            <select value={event} onChange={eventChange => {selectEvent(eventChange.target.value); selectWorklog(''); reset();}}>
              {builtInEvents.map(kind => <option key={kind} value={kind}>{t(`notifications.event.${kind}`)}</option>)}
              {customEvents.items.filter(item => !item.archived).map(item => <option key={item.id} value={'custom:' + item.id}>{item.name}</option>)}
            </select>
          </Field>
          {customEvents.hasMore && <More busy={customEvents.busy} more={customEvents.more} />}
          <Notice error={customEvents.error} />
        </div>
        <details>
          <summary>{t('notifications.helper.context')}</summary>
          <div className="notification-helper-context">
            <PickEntry path={adminPath + '/accounts'} label={t('notifications.helper.actor')} value={actor?.id ?? ''}
              initial={actor} onChange={value => {selectActor(value); reset();}} />
          </div>
        </details>
        {event === 'mentioned' && <label className="notification-helper-check">
          <input type="checkbox" checked={mentioned} onChange={e => {setMentioned(e.target.checked); reset();}} />
          {t('notifications.helper.mentioned')}
        </label>}
        {needsWorklog && <div className="notification-helper-choice">
          <Field label={t('notifications.helper.worklog')}>
            <select disabled={!issue} value={worklogId} onChange={e => {selectWorklog(e.target.value); reset();}}>
              <option value="">{t('permissions.select')}</option>
              <option value="public">{t('notifications.helper.publicWorklog')}</option>
              {worklogs.items.map(({id, author, startedAt}) => <option key={id} value={id}>
                {t('notifications.helper.worklogLabel', {name: author.name, date: date(startedAt)})}
              </option>)}
            </select>
          </Field>
          {worklogs.hasMore && <More busy={worklogs.busy} more={worklogs.more} />}
          <Notice error={worklogs.error} />
        </div>}
        <div className="notification-helper-submit"><button className="btn primary" disabled={!issue || !recipient?.id}>
          {t('notifications.helper.check')}
        </button></div>
      </fieldset>
      {task.busy && <Loading />}
      <Notice error={task.error} />
    </form>
    {answer && <section className="notification-helper-panel" aria-labelledby={title}>
      <h2 id={title} tabIndex={-1} ref={focus}>{t('notifications.helper.result', {key: answer.issueKey})}</h2>
      <dl className="notification-helper-summary">
        <dt>{t('notifications.helper.scheme')}</dt><dd><Link to="/admin/notification-schemes">{answer.scheme.name}</Link></dd>
        <dt>{t('notifications.helper.matches')}</dt><dd>
          {answer.matched.length ? <ul>{answer.matched.map(kind => <li key={kind}>
            {lookup(`notifications.recipient.${kind}`) ?? t('notifications.helper.unknownRecipient')}
          </li>)}</ul> : t('notifications.helper.noMatches')}
        </dd>
        <dt>{t('notifications.helper.inApp')}</dt><dd>{t(`notifications.helper.result.${answer.inApp}`)}</dd>
        <dt>{t('notifications.helper.email')}</dt><dd>{t(`notifications.helper.result.${answer.email}`)}</dd>
        {answer.timing && <><dt>{t('notifications.helper.mode')}</dt><dd>{t(`notifications.helper.timing.${answer.timing}`)}</dd></>}
      </dl>
    </section>}
  </>;
}

function FieldHelper() {
  const {t} = useText();
  const task = useTask();
  const [issue, selectIssue] = useState<IssueSearchResult | null>(null);
  const [field, selectField] = useState<Named>();
  const [answer, setAnswer] = useState<FieldHelperResult>();
  const focus = useAnswerFocus(answer);
  const issueControl = useRef<HTMLDivElement>(null);
  const fieldControl = useRef<HTMLDivElement>(null);
  const title = useId();
  const reset = () => {setAnswer(undefined); task.clear();};
  return <>
    <form className="notification-helper-panel" onSubmit={event => {
      event.preventDefault();
      if (!issue || !field?.id) return;
      const query = new URLSearchParams({issueKey: issue.key, fieldId: field.id});
      setAnswer(undefined);
      void task.run(async () => {
        setAnswer(await get<FieldHelperResult>(path + '/fields?' + query));
      });
    }}>
      <fieldset className="notification-helper-form" disabled={task.busy}>
        <div ref={issueControl}><IssuePicker label={t('notifications.helper.issue')} value={issue} onChange={value => {
          selectIssue(value); selectField(undefined); reset();
          requestAnimationFrame(() => (value ? fieldControl : issueControl).current?.querySelector('input')?.focus());
        }} /></div>
        {issue ? <div ref={fieldControl}><HelperFieldPicker key={issue.id} issueKey={issue.key} choice={field}
          select={value => {selectField(value); reset();}} /></div> : <p className="notification-helper-empty">{t('notifications.helper.fieldChooseIssue')}</p>}
        <div className="notification-helper-submit"><button className="btn primary" disabled={!issue || !field?.id}>
          {t('notifications.helper.check')}
        </button></div>
      </fieldset>
      {task.busy && <Loading />}
      <Notice error={task.error} />
    </form>
    {answer && <section className="notification-helper-panel" aria-labelledby={title}>
      <h2 id={title} tabIndex={-1} ref={focus}>{t('notifications.helper.result', {key: answer.issueKey})}</h2>
      <dl className="notification-helper-summary">
        <dt>{t('notifications.helper.field')}</dt><dd>{field?.name}</dd>
        <dt>{t('notifications.helper.configuration')}</dt><dd>
          {t(`notifications.helper.configuration.${answer.configuration.reason}`)}
          {answer.configuration.configuration && <span>{answer.configuration.configuration.name}</span>}
          {answer.configuration.required && <span>{t('notifications.helper.required')}</span>}
        </dd>
        {answer.configuration.scheme && <><dt>{t('notifications.helper.configurationScheme')}</dt>
          <dd>{answer.configuration.scheme.name}</dd></>}
        {answer.configuration.context && <><dt>{t('notifications.helper.contextName')}</dt>
          <dd>{answer.configuration.context.name}</dd></>}
        <dt>{t('notifications.helper.layout')}</dt><dd>
          {t(`notifications.helper.layout.${answer.layout.reason}`)}
          {answer.layout.section && <span>{t(`screens.section.${answer.layout.section}`)}</span>}
        </dd>
      </dl>
      <h3>{t('notifications.helper.screens')}</h3>
      <ul className="notification-helper-screens">
        {answer.screens.map(screen => <li key={screen.operation}>
          <strong>{t(`screens.operation.${screen.operation}`)}</strong>
          <span>{t(`notifications.helper.screen.${screen.reason}`)}</span>
          {screen.screen && <span>{screen.screen.name}</span>}
          {screen.tab && <span>{screen.tab}</span>}
          {screen.required && <span>{t('notifications.helper.required')}</span>}
        </li>)}
      </ul>
    </section>}
  </>;
}

function HelperFieldPicker({issueKey, choice, select}: {issueKey: string; choice?: Named; select: (value?: Named) => void}) {
  const {t, locale} = useText();
  const [search, setSearch] = useState('');
  const fields = usePages<Named>(path + '/fields/options/' + issueKey + '?' + new URLSearchParams({q: search.trim()}));
  const query = search.trim().toLocaleLowerCase(locale);
  const builtIn = screenCoreFields.map(id => ({id, name: t(screenFieldLabels[id])}));
  const options: Named[] = [...builtIn.filter(field => field.name.toLocaleLowerCase(locale).includes(query)), ...fields.items];
  const shown = choice && !options.some(option => option.id === choice.id) ? [choice, ...options] : options;
  return <div className="notification-helper-choice">
    <Input label={t('notifications.helper.fieldSearch')} maxLength={120} type="search" value={search} onChange={e => setSearch(e.target.value)} />
    <Field label={t('notifications.helper.field')}>
      <select value={choice?.id ?? ''} onChange={e => select(shown.find(item => item.id === e.target.value))}>
        <option value="">{t('screens.selectField')}</option>
        {shown.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
    </Field>
    {fields.hasMore && <More busy={fields.busy} more={fields.more} />}
    <Notice error={fields.error} />
  </div>;
}
