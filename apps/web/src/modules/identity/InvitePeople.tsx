import {useState} from 'react';
import {Link} from 'react-router-dom';
import {
  directoryInviteSchema, invitationImportSchema, inviteSchema,
  type InvitationImportResult, type InvitationResult, type LinkResult,
} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';
import {adminPath, type Named} from '../permissions/controls';
import {DirectoryPicker} from '../permissions/DirectoryPickers';

export function InvitePeopleDialog({kind, groupsAllowed, close, saved}: {
  kind: 'single' | 'csv';
  groupsAllowed: boolean;
  close: () => void;
  saved: (result?: LinkResult) => void;
}) {
  const {t, errorText, number} = useText();
  const task = useTask();
  const [selected, select] = useState<Named[]>([]);
  const [delivery, setDelivery] = useState(groupsAllowed ? 'link' : 'email');
  const [csv, setCsv] = useState<File>();
  const [report, setReport] = useState<InvitationImportResult>();
  const heading = t(kind === 'single' ? 'identity.inviteUser' : 'identity.importUsers');
  return <SecurityDialog title={heading} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(event.currentTarget));
      const groupIds = selected.map(({id}) => id);
      void task.run(async () => {
        if (kind === 'single') {
          const result = await send<InvitationResult>('/invites', 'POST', directoryInviteSchema, {...data, delivery, groupIds});
          saved('url' in result ? result : undefined);
          close();
        } else {
          if (!csv || csv.size > 92_000) throw new RequestError('CSV_FILE_LIMIT', 400);
          const content = await csv.text();
          if (new TextEncoder().encode(JSON.stringify({csv: content, groupIds})).length > 97_000)
            throw new RequestError('CSV_FILE_LIMIT', 400);
          const result = await send<InvitationImportResult>('/invites/import', 'POST', invitationImportSchema, {csv: content, groupIds});
          setReport(result);
          setCsv(undefined);
          saved();
        }
      });
    }}>
      {kind === 'single' ? <>
        <Input label={t('workspace.name')} name="name" maxLength={120} autoComplete="off" data-dialog-focus required />
        <Input label={t('mfa.email')} name="email" type="email" maxLength={254} autoComplete="off" required />
        {groupsAllowed && <Field label={t('identity.inviteDelivery')}>
          <select name="delivery" value={delivery} onChange={event => setDelivery(event.target.value)}>
            <option value="link">{t('identity.makeLink')}</option>
            <option value="email">{t('identity.emailInvitation')}</option>
          </select>
        </Field>}
      </> : <FilePicker label={t('identity.csvFile')} files={csv ? [csv] : []} accept=".csv,text/csv"
        onFiles={([file]) => {setCsv(file); setReport(undefined); task.clear();}}
        hint="identity.csvHelp" disabled={task.busy} testId="invite-csv-file" />}
      {groupsAllowed && <DirectoryPicker path={adminPath + '/groups'} label={t('permissions.groups')}
        selected={selected} change={select} />}
      <Notice {...task} />
      {report && <div className="stack">
        <p role="status">{t('identity.csvResult', {count: number(report.invited)})}</p>
        {report.errors.length > 0 && <ul className="directory-csv-errors">
          {report.errors.map((row, index) => <li key={index}>
            {t('identity.csvError', {row: number(row.row), problem: errorText(row.code)})}
          </li>)}
        </ul>}
      </div>}
      <div className="button-row">
        <button className="btn primary" type="submit" disabled={task.busy || (kind === 'csv' && !csv)}>
          {t(kind === 'csv' ? 'identity.importUsers' : delivery === 'link' ? 'identity.makeLink' : 'identity.emailInvitation')}
        </button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>
          {t(report ? 'workspace.close' : 'workspace.cancel')}
        </button>
      </div>
    </form>
  </SecurityDialog>;
}

export function InviteMenuLink() {
  const {user} = useSession();
  const {t} = useText();
  const admin = user?.actions?.includes('permission-directory.users.admin');
  const available = useResource<{available: boolean}>(user && !user.anonymous && !admin ? '/invites/availability' : null);
  if (admin) return <Link to="/admin/users"><Icon name="users" />{t('identity.inviteUser')}</Link>;
  if (!available.data?.available) return null;
  return <Link to="/invite-user"><Icon name="users" />{t('identity.inviteUser')}</Link>;
}

export function InviteUserPage() {
  const {t} = useText();
  const policy = useResource<{available: boolean}>('/invites/availability');
  const task = useTask();
  return <>
    <Title title={t('identity.inviteUser')} />
    <Notice error={policy.error} />
    {!policy.data && !policy.error && <Loading />}
    {policy.data && (!policy.data.available ? <Notice error="FORBIDDEN" /> :
      <form className="panel form-column stack" onSubmit={event => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget));
        const form = event.currentTarget;
        void task.run(async () => {
          await send('/invites/request', 'POST', inviteSchema, values);
          form.reset();
        }, 'identity.inviteRequestReceived');
      }}>
        <p>{t('identity.inviteRequestHelp')}</p>
        <Input label={t('workspace.name')} name="name" maxLength={120} required />
        <Input label={t('mfa.email')} name="email" type="email" maxLength={254} required />
        <Notice {...task} />
        <button className="btn primary directory-form-submit" disabled={task.busy}>{t('identity.inviteSubmit')}</button>
      </form>)}
  </>;
}
