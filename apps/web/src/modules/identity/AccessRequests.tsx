import {useState} from 'react';
import {Link, Navigate, useOutletContext, useSearchParams} from 'react-router-dom';
import {accessRequestDecisionSchema, accessRequestResourceSchema, inviteSchema, siteAccessRequestSchema, type AccessRequest, type Project} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Badge, Field, Input, Loading, Logo, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {LoginProofStatus, useLoginProof} from '../mfa/LoginProof';

const requestKinds: Record<AccessRequest['kind'], MessageKey> = {
  site: 'identity.requestSite',
  invitation: 'identity.requestInvite',
  project: 'identity.requestProject',
  issue: 'identity.requestIssue',
  mention: 'identity.requestMention',
};
const statuses: Record<AccessRequest['status'], MessageKey> = {
  pending: 'identity.requestPending',
  approved: 'identity.requestApproved',
  declined: 'identity.requestDeclined',
};

export function useSiteAccessRequests(enabled: boolean) {
  return useResource<{available: boolean}>(enabled ? '/access-requests/availability' : null);
}

export function RequestAccessPage() {
  const {t, locale} = useText();
  const {user, required, setAuthLanguage} = useSession();
  const [params] = useSearchParams();
  const task = useTask();
  const requestedTarget = params.get('target');
  const reference = params.get('reference')?.slice(0, 100) ?? '';
  const knownTarget = requestedTarget === 'project' || requestedTarget === 'issue';
  const signedIn = user && !user.anonymous;
  const resource = signedIn && knownTarget;
  const site = useSiteAccessRequests(!required && !resource);
  const proof = useLoginProof('/access-requests/captcha');
  if (required) return <Navigate to="/setup" replace />;
  return <main className="auth-page">
    <header className="auth-header">
      <Logo />
      {!signedIn && <LocaleSelect value={locale} aria-label={t('identity.language')} onChange={setAuthLanguage} />}
    </header>
    <section className="auth-card">
      <span className="auth-symbol"><Icon name="lock" /></span>
      <h1>{t('identity.requestAccess')}</h1>
      <Notice {...task} error={!resource && site.data?.available === false ? undefined : task.error ?? site.error} />
      {!resource && !site.data && !site.error && <Loading />}
      {!resource && site.data?.available === false && <p className="intro">{t('identity.requestSiteUnavailable')}</p>}
      {!task.success && (resource || site.data?.available) && <form className="stack" onSubmit={event => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget));
        void task.run(async () => {
          if (resource) {
            await send('/access-requests/resource', 'POST', accessRequestResourceSchema, values);
            return;
          }
          const input = inviteSchema.safeParse(values);
          if (!input.success) throw new RequestError('INVALID_INPUT',400);
          try {
            if (!await proof.solve(input.data.email)) return;
            await send('/access-requests', 'POST', siteAccessRequestSchema, {...input.data,captcha:proof.take()});
          } catch (error) {
            if (error instanceof RequestError && error.status === 403) site.refresh();
            throw error;
          } finally {
            proof.reset();
          }
        }, 'identity.accessReceived');
      }}>
        {resource ? <>
          <p>{t('identity.requestResourceHelp')}</p>
          <Field label={t('identity.requestTarget')}>
            <select name="target" defaultValue={requestedTarget}>
              <option value="project">{t('identity.requestProject')}</option>
              <option value="issue">{t('identity.requestIssue')}</option>
            </select>
          </Field>
          <Input label={t('identity.requestReference')} name="reference" maxLength={100} defaultValue={reference} required />
        </> : <>
          <p>{t('identity.requestSiteHelp')}</p>
          <Input label={t('workspace.name')} name="name" maxLength={120} autoComplete="name" required
            disabled={task.busy} defaultValue={signedIn ? user.name : ''} />
          <Input label={t('mfa.email')} name="email" type="email" autoComplete="email" maxLength={254}
            required disabled={task.busy} defaultValue={signedIn ? user.email : ''} />
          <LoginProofStatus state={proof.state} posting />
        </>}
        <button className="btn primary wide" disabled={task.busy}>
          {!resource && task.busy ? t('mfa.captchaWaiting') : <>{t('identity.requestSubmit')}<Icon name="arrow" /></>}
        </button>
      </form>}
      <div className="security-auth-links">
        <Link to={signedIn ? '/projects' : '/login'}>{t(signedIn ? 'workspace.allProjects' : 'identity.goLogin')}</Link>
      </div>
    </section>
  </main>;
}

export function AdminAccessRequests() {
  const {user} = useSession();
  if (!user?.actions?.includes('permission-directory.users.admin') && !user?.actions?.includes('admin.users.manage'))
    return <Notice error="FORBIDDEN" />;
  return <AccessRequests endpoint="/access-requests" />;
}

export function ProjectAccessRequests() {
  const {project} = useOutletContext<{project: Project}>();
  return <AccessRequests endpoint={`/projects/${project.id}/access-requests`} readOnly={project.archived} />;
}

function AccessRequests({endpoint, readOnly}: {endpoint: string; readOnly?: boolean}) {
  const {t, date} = useText();
  const [status, setStatus] = useState<AccessRequest['status']>('pending');
  const [version, invalidate] = useState(0);
  const requests = usePages<AccessRequest>(endpoint + '?' + new URLSearchParams({status}), version);
  const task = useTask();
  function decide(id: string, decision: 'approved' | 'declined') {
    void task.run(async () => {
      await send(endpoint + '/' + id + '/decision', 'POST', accessRequestDecisionSchema, {decision});
      invalidate(value => value + 1);
    }, decision === 'approved' ? 'identity.requestApproved' : 'identity.requestDeclined');
  }
  return <>
    <Title title={t('identity.accessRequests')} />
    <div className="directory-filters">
      <Field label={t('projects.status')}>
        <select value={status} onChange={event => setStatus(event.target.value as AccessRequest['status'])}>
          {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
      </Field>
    </div>
    <Notice {...task} />
    <Notice error={requests.error} />
    {!requests.loaded && !requests.error && <Loading />}
    {requests.loaded && (requests.items.length === 0
      ? <p className="empty directory-empty">{t('identity.noRequests')}</p>
      : <div className="table-panel"><table className="directory-request-table">
        <thead><tr><th>{t('identity.requester')}</th><th>{t('identity.requestTarget')}</th>
          <th>{t('identity.requestDate')}</th><th>{t('projects.status')}</th>
          {!readOnly && status === 'pending' && <th><span className="sr-only">{t('identity.accountActions')}</span></th>}
        </tr></thead>
        <tbody>{requests.items.map(item => <tr key={item.id}>
          <td><strong>{item.name ?? t('identity.unknownRequester')}</strong>
            {item.email && <small className="directory-account-date">{item.email}</small>}
          </td>
          <td>{t(requestKinds[item.kind])}{item.reference && <small className="directory-account-date">{item.reference}</small>}</td>
          <td>{date(item.createdAt)}</td>
          <td><Badge text={t(statuses[item.status])} variant={item.status === 'approved' ? 'live' : 'neutral'} /></td>
          {!readOnly && status === 'pending' && <td><div className="button-row">
            <button className="btn" type="button" disabled={task.busy} onClick={() => decide(item.id, 'approved')}>{t('identity.approveRequest')}</button>
            <button className="text-btn" type="button" disabled={task.busy} onClick={() => decide(item.id, 'declined')}>{t('identity.declineRequest')}</button>
          </div></td>}
        </tr>)}</tbody>
      </table></div>)}
    {requests.hasMore && <button className="btn more" type="button" disabled={requests.busy} onClick={requests.more}>{t('workspace.more')}</button>}
  </>;
}
