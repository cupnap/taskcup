import { useState, type FormEvent } from 'react';
import {
  releaseApprovalSchema, releaseApproverPatchSchema,
  type Project, type ReleaseApprover, type ReleaseApprovers, type ReleaseVersion,
} from '@taskcup/shared';
import { send } from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { useSession } from '../../session';
import { Avatar, Badge, Field, Input, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issueFormText } from '../issues/api';
import { IssueDialog } from '../issues/common';
import { UserSelect } from '../projects/UserSelect';

export function Approvals({project, version, endpoint}: {project: Project; version: ReleaseVersion; endpoint: string}) {
  const {t} = useText();
  const {user} = useSession();
  const data = useResource<ReleaseApprovers>(endpoint + '/approvers');
  useProjectEvents(project.id, event => {
    if (event.type === 'releases.changed' && event.payload.versionId === version.id) data.refresh();
  }, data.refresh);
  const [editing, setEditing] = useState(false);
  const [decision, setDecision] = useState<ReleaseApprover>();
  const mine = data.data?.items.find(approver => approver.userId === user?.id);
  const demo = useDemoMode();
  const canApprove = !demo && mine && version.status === 'unreleased' && project.actions.includes('releases.approve');
  const close = () => {
    setEditing(false);
    setDecision(undefined);
  };
  const saved = () => {
    close();
    data.refresh();
  };
  return (
    <section className="release-panel">
      <header className="release-section-heading">
        <h2>{t('releases.approvers')}</h2>
        {!demo && data.data?.canManage && <button className="btn" type="button" onClick={() => setEditing(true)}>
          {t('releases.editApprovers')}
        </button>}
      </header>
      <Notice error={data.error} />
      {!data.data && !data.error && <Loading />}
      {data.data?.items.length === 0 && <p className="muted">{t('releases.approversEmpty')}</p>}
      {data.data?.items.length ? (
        <ul className="release-approver-list">
          {data.data.items.map(approver => (
            <li key={approver.userId}>
              <Avatar name={approver.name} />
              <div>
                <strong>{approver.name}</strong>
                {approver.description && <p className="muted">{approver.description}</p>}
                {approver.reason && <p className="release-decline-reason">{approver.reason}</p>}
              </div>
              <Badge text={t(`releases.${approver.state}`)} variant={'release-review ' + approver.state} />
            </li>
          ))}
        </ul>
      ) : null}
      {canApprove && <button type="button" className="btn" onClick={() => setDecision(mine)}>{t('releases.decision')}</button>}
      {editing && data.data?.canManage && (
        <EditApprovers endpoint={endpoint} current={data.data.items} close={close} saved={saved} />
      )}
      {decision && <ApprovalResponse endpoint={endpoint} current={decision} close={close} saved={saved} />}
    </section>
  );
}

function EditApprovers({endpoint, current, close, saved}: {
  endpoint: string;
  current: ReleaseApprover[];
  close: () => void;
  saved: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [selection, setSelection] = useState<{userId: string; description: string}[]>(current.map(({userId, description}) => ({userId, description})));
  const [candidate, setCandidate] = useState('');
  const [adding, setAdding] = useState(false);
  function add(setup: FormData) {
    if (!candidate || selection.some(person => person.userId === candidate)) return;
    const description = issueFormText(setup, 'description');
    setSelection([...selection, {userId: candidate, description}]);
    setCandidate('');
    setAdding(false);
  }
  const [names, setNames] = useState(new Map(current.map(({userId, name}) => [userId, name])));
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || adding) return;
    void task.run(async () => {
      await send(endpoint + '/approvers', 'PUT', releaseApproverPatchSchema, {items: selection});
      saved();
    });
  }
  return (
    <IssueDialog title={t('releases.editApprovers')} close={() => {if (!task.busy) close();}}>
      <form className="stack" onSubmit={save}>
        {selection.length > 0 && (
          <ul className="release-approver-editor">
            {selection.map(person => {
              const name = names.get(person.userId) ?? t('releases.chooseApprover');
              return (
                <li key={person.userId}>
                  <div className="release-approver-name">
                    <strong>{name}</strong>
                    <button className="icon-btn" type="button" aria-label={t('releases.removeApprover', {name})}
                      onClick={() => setSelection(selection.filter(item => item.userId !== person.userId))}><Icon name="close" /></button>
                  </div>
                  <Input label={t('releases.approvalDescription')} maxLength={1000} value={person.description}
                    onChange={event => setSelection(selection.map(item => item.userId === person.userId
                      ? {...item, description: event.target.value} : item))} />
                </li>
              );
            })}
          </ul>
        )}
        {adding ? (
          <div className="release-approver-add">
            <div onChange={event => {
              if (!(event.target instanceof HTMLSelectElement) || !event.target.value) return;
              const id = event.target.value;
              const name = event.target.selectedOptions[0]!.textContent;
              if (name) setNames(existing => new Map(existing).set(id, name));
            }}>
              <UserSelect path={endpoint + '/approver-candidates'} label={t('releases.chooseApprover')} name="candidate"
                value={candidate} searchLabel={t('releases.searchApprovers')} onChange={setCandidate} optional={t('releases.chooseApprover')} />
            </div>
            <Input label={t('releases.approvalDescription')} name="description" maxLength={1000} />
            <div className="button-row">
              <button className="btn" type="button" disabled={!candidate || selection.some(person => person.userId === candidate)}
                onClick={event => add(new FormData(event.currentTarget.form!))}>{t('releases.addApprover')}</button>
              <button className="text-btn" type="button" onClick={() => {setAdding(false); setCandidate('');}}>
                {t('releases.cancelAddApprover')}
              </button>
            </div>
          </div>
        ) : (
          <button className="text-btn release-align-start" type="button" onClick={() => setAdding(true)} data-initial-focus disabled={selection.length >= 100}>
            {t('releases.addApprover')}
          </button>
        )}
        <Notice error={task.error} />
        <div className="button-row">
          <button className="btn primary" disabled={task.busy || adding}>{t('issues.save')}</button>
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

function ApprovalResponse({endpoint, current, close, saved}: {
  endpoint: string;
  current: ReleaseApprover;
  close: () => void;
  saved: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [decline, setDecline] = useState(current.state === 'declined');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const body = decline
      ? {state: 'declined', reason: new FormData(event.currentTarget).get('reason')}
      : {state: 'approved'};
    void task.run(async () => {
      await send(endpoint + '/approval', 'POST', releaseApprovalSchema, body);
      saved();
    });
  }
  return (
    <IssueDialog title={t('releases.decision')} close={() => {if (!task.busy) close();}}>
      <form className="stack" onSubmit={submit}>
        {current.description && <p>{current.description}</p>}
        <Field label={t('releases.decision')}>
          <select value={decline ? 'declined' : 'approved'} onChange={event => setDecline(event.target.value === 'declined')} data-initial-focus>
            <option value="approved">{t('releases.approve')}</option>
            <option value="declined">{t('releases.decline')}</option>
          </select>
        </Field>
        {decline && <Field label={t('releases.decisionReason')}>
          <textarea name="reason" defaultValue={current.reason ?? ''} maxLength={1000} rows={3} />
        </Field>}
        <Notice error={task.error} />
        <div className="button-row">
          <button className="btn primary" type="submit" disabled={task.busy}>{t('issues.save')}</button>
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}
