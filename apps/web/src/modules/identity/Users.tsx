import { useState, useRef } from 'react';
import {Link, useLocation} from 'react-router-dom';
import {
  userPatchSchema,
  type LinkResult,
  type User,
} from '@taskcup/shared';
import { command, get, send } from '../../client';
import { useText, type MessageKey } from '../../i18n';
import {
  Avatar,
  Badge,
  Input,
  Loading,
  Notice,
  Title,
} from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { useSession } from '../../session';
import { useAdminVerification, verifyAdministrator, VerifyProvider } from '../mfa/AdminGate';
import { SecurityDialog } from '../mfa/Dialog';
import {InvitePeopleDialog} from './InvitePeople';
import {ManagedProfileDialog} from './ManagedProfileDialog';

function ShareLink({ result, reset }: { result: LinkResult; reset: boolean }) {
  const { t, date } = useText();
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const href = new URL(result.url, window.location.origin).href;
  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('unavailable');
      await navigator.clipboard.writeText(href);
      setCopied(true);
    } catch {
      ref.current?.focus();
      ref.current?.select();
      setCopied(document.execCommand('copy'));
    }
  }
  return (
    <section className="panel share-panel">
      <h2>{t(reset ? 'identity.resetLink' : 'identity.inviteLink')}</h2>
      <p>{t(reset ? 'identity.resetNotice' : 'identity.inviteNotice')}</p>
      <div className="share-field">
        <input
          ref={ref}
          readOnly
          aria-label={t(reset ? 'identity.resetLink' : 'identity.inviteLink')}
          value={href}
          onFocus={(e) => e.target.select()}
        />
        <button
          className="btn"
          onClick={() => {
            void copy();
          }}
        >
          <Icon name="copy" />
          {t(copied ? 'identity.copied' : 'identity.copy')}
        </button>
      </div>
      <small>
        {t('identity.expires')} {date(result.expiresAt)}
      </small>
    </section>
  );
}
export function Users() {
  const { t, date } = useText();
  const { user, setUser } = useSession();
  const [invite, setInvite] = useState<'single' | 'csv'>();
  const [link, setLink] = useState<{ result: LinkResult; reset: boolean }>();
  const [mfaReset, setMfaReset] = useState<User>();
  const [editProfile, setEditProfile] = useState<User>();
  const [profileSaved, setProfileSaved] = useState(false);
  const [emailQueued, setEmailQueued] = useState(false);
  const [mfaResetDone, setMfaResetDone] = useState(false);
  const [version, refresh] = useState(0);
  const task = useTask();
  const state = useLocation().state as {managedEmail?:unknown}|null;
  const managed = user?.actions?.includes('admin.users.manage') === true;
  const allowed = managed || user?.actions?.includes('permission-directory.users.admin');
  const [query, setQuery] = useState(typeof state?.managedEmail === 'string' ? state.managedEmail : '');
  const list = usePages<User>(allowed ? '/users?' + new URLSearchParams({q: query}) : null, version);
  if (!allowed) return <Notice error="FORBIDDEN" />;
  async function patch(person: User, data: unknown) {
    const updated = await send<User>(
      '/users/' + person.id,
      'PATCH',
      userPatchSchema,
      data,
    );
    if (user?.id === updated.id)
      setUser(updated.active ? await get<User>('/profile') : null);
    refresh((v) => v + 1);
  }
  function accountActions(
    person: User,
  ): { label: MessageKey; action: () => Promise<void>; confirm?: boolean | string; success?: MessageKey }[] {
    const activation = {
      label: person.active ? 'identity.deactivate' : 'identity.activate',
      action: () => patch(person, {active: !person.active}), confirm: true,
    } as const;
    if (!managed) return person.sysadmin || person.serviceAccount || person.deletionAt || person.status === 'invited' ? [] : [activation];
    if (person.serviceAccount) return [activation];
    const edit = {label: 'identity.editManagedProfile', action: async () => setEditProfile(person)} as const;
    const deletion = {
      label: 'identity.scheduleDeletion',
      confirm: t('identity.scheduleDeletionConfirm', {name: person.name}),
      action: async () => {
        await command(`/users/${person.id}/deletion`);
        if (user?.id === person.id) setUser(null);
        refresh(v => v + 1);
      },
      success: 'identity.deletionScheduled',
    } as const;
    if (person.deletionAt) return [{
      label: 'identity.cancelDeletion',
      confirm: t('identity.cancelDeletionConfirm', {name: person.name}),
      action: async () => {
        await command(`/users/${person.id}/deletion`, 'DELETE');
        refresh(v => v + 1);
      },
      success: 'identity.deletionCancelled',
    }];
    if (person.status === 'invited')
      return [
        edit,
        {
          label: 'identity.reissue',
          action: async () =>
            setLink({
              result: await command<LinkResult>(
                '/invites/' + person.id + '/reissue',
              ),
              reset: false,
            }),
        },
        {
          label: 'identity.revoke',
          confirm: true,
          success: 'identity.revoked',
          action: async () => {
            await command('/invites/' + person.id, 'DELETE');
            setLink((current) =>
              current?.result.userId === person.id ? undefined : current,
            );
            refresh((v) => v + 1);
          },
        },
        deletion,
      ];
    const securityActions = person.active ? [
      {
        label: 'mfa.sessionsEndAll' as const,
        confirm: t('mfa.sessionsEndAllConfirm', {name:person.name}),
        success: 'mfa.sessionsEndedAll' as const,
        action: async () => {
          await command('/admin/security/users/' + person.id + '/sessions', 'DELETE');
          if (user?.id === person.id) setUser(null);
        },
      },
      {
        label: 'mfa.forcePassword' as const,
        confirm: t('mfa.forcePasswordConfirm', {name:person.name}),
        success: 'mfa.forcedPassword' as const,
        action: async () => {
          await command('/admin/security/users/' + person.id + '/force-password');
          if (user?.id === person.id) setUser(null);
        },
      },
      ...(user?.id === person.id ? [] : [{
        label: 'mfa.resetFactors' as const,
        action: async () => {
          setMfaReset(person);
        },
      }]),
    ] : [];
    return [
      edit,
      ...(person.active ? [{
        label: 'identity.resetLink',
        action: async () => {
          const result = await command<LinkResult>(
            '/users/' + person.id + '/reset',
          );
          setLink({ result, reset: true });
        },
      } as const] : []),
      ...securityActions,
      activation,
      {
        label: person.sysadmin ? 'identity.revokeAdmin' : 'identity.grantAdmin',
        confirm: true,
        action: () => patch(person, { sysadmin: !person.sysadmin }),
      },
      deletion,
    ];
  }
  return (
    <>
      <Title title={t('workspace.users')}>
        <div className="button-row directory-title-actions">
          {managed && <>
            <a className="btn" download href="/api/users/export"><Icon name="archive" />{t('identity.exportUsers')}</a>
            <button className="btn" type="button" aria-haspopup="dialog" onClick={() => setInvite('csv')}>
              {t('identity.importUsers')}
            </button>
          </>}
          <button className="btn primary" type="button" aria-haspopup="dialog" onClick={() => {
            setEmailQueued(false);
            setLink(undefined);
            setInvite('single');
          }}>
            <Icon name="plus" />
            {t('identity.inviteUser')}
          </button>
        </div>
      </Title>
      <div className="directory-filters">
        <Input label={t('identity.searchAccounts')} type="search" value={query} maxLength={254}
          onChange={event => setQuery(event.target.value)} />
        {managed && <Link className="btn" to="/admin/users/policy"><Icon name="settings" />{t('identity.directoryPolicy')}</Link>}
      </div>
      {invite && <InvitePeopleDialog kind={invite} groupsAllowed={managed} close={() => setInvite(undefined)} saved={result => {
        if (result) setLink({result, reset: false});
        if (!result && invite === 'single') setEmailQueued(true);
        refresh(v => v + 1);
      }} />}
      {link && <ShareLink key={link.result.url} {...link} />}
      <Notice {...task} />
      {emailQueued && <Notice success="identity.inviteEmailQueued" />}
      {profileSaved && <Notice success="workspace.saved" />}
      {mfaResetDone && <Notice success="mfa.factorsReset" />}
      <Notice error={list.error} />
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && <p className="empty directory-empty">
        {t(query ? 'identity.noMatchingAccounts' : 'identity.noAccounts')}
      </p>}
      {list.loaded && list.items.length > 0 && (
        <div className="table-panel">
          <table className="users-table">
            <thead>
              <tr>
                <th>{t('identity.account')}</th>
                <th>{t('projects.role')}</th>
                <th>{t('projects.status')}</th>
                <th>{t('identity.lastActivity')}</th>
                <th>
                  <span className="sr-only">
                    {t('identity.accountActions')}
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.items.map((person) => (
                <tr key={person.id}>
                  <td>
                    <div className="person">
                      <Avatar name={person.name} />
                      <div>
                        <strong>{person.name}</strong> {person.serviceAccount && <Badge text={t('integrations.bot')}/>}
                        <small>{person.email}</small>
                      </div>
                    </div>
                  </td>
                  <td>
                    {t(
                      person.sysadmin
                        ? 'identity.sysadmin'
                        : 'identity.userRole',
                    )}
                  </td>
                  <td>
                    <Badge
                      variant={person.status === 'active' ? 'live' : 'neutral'}
                      text={t(
                        person.deletionAt ? 'identity.pendingDeletion' : person.status === 'invited'
                          ? 'identity.invited'
                          : person.active
                            ? 'identity.activeUser'
                            : 'identity.inactiveUser',
                      )}
                    />
                    {person.deletionAt && <small className="directory-account-date">
                      {t('identity.deletesOn', {date: date(person.deletionAt)})}
                    </small>}
                  </td>
                  <td>
                    <span className="directory-activity-label">{t('identity.lastActivity')}</span>
                    {person.lastActiveAt ? date(person.lastActiveAt) : t('identity.neverActive')}
                    {person.lastLoginAt && <small className="directory-account-date">
                      {t('identity.lastLogin', {date: date(person.lastLoginAt)})}
                    </small>}
                  </td>
                  <td>
                    {accountActions(person).length > 0 &&
                    <details className="actions">
                      <summary
                        className="icon-btn"
                        aria-label={t('workspace.accountActionsFor', {
                          name: person.name,
                        })}
                      >
                        <Icon name="dots" />
                      </summary>
                      <div className="popover">
                        {accountActions(person).map((item) => (
                          <button
                            type="button"
                            key={item.label}
                            onClick={(event) => {
                              const menu = event.currentTarget.closest('details');
                              menu?.removeAttribute('open');
                              menu?.querySelector('summary')?.focus();
                              setMfaResetDone(false);
                              setProfileSaved(false);
                              if (
                                !item.confirm ||
                                window.confirm(typeof item.confirm === 'string' ? item.confirm : t(item.label) + '?')
                              )
                                void task.run(item.action, item.success);
                            }}
                            disabled={task.busy}
                          >
                            {t(item.label)}
                          </button>
                        ))}
                      </div>
                    </details>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.hasMore && (
        <button className="btn more" onClick={list.more} disabled={list.busy}>
          {t('workspace.more')}
        </button>
      )}
      {mfaReset && <ResetFactorsDialog person={mfaReset} close={() => setMfaReset(undefined)} complete={() => {
        setMfaReset(undefined);
        setMfaResetDone(true);
      }} />}
      {editProfile && <ManagedProfileDialog person={editProfile} close={() => setEditProfile(undefined)} saved={emailChanged => {
        if (emailChanged && editProfile.id === user?.id) setUser(null);
        setEditProfile(undefined);
        setProfileSaved(true);
        refresh(v => v + 1);
      }} />}
    </>
  );
}

function ResetFactorsDialog({person, close, complete}: {person: User; close: () => void; complete: () => void}) {
  const {t} = useText();
  const task = useTask();
  const verification = useAdminVerification();
  const provider = verification.data?.provider;
  const help = t(provider ? 'mfa.resetFactorsProviderHelp' : 'mfa.resetFactorsHelp',{name:person.name});
  return <SecurityDialog title={t('mfa.resetFactors')} close={close} busy={task.busy}>
    {verification.error ? <>
      <Notice error={verification.error} />
      <button className="btn" type="button" onClick={verification.refresh}>{t('workspace.retry')}</button>
    </> : !verification.data ? <Loading /> : provider && !verification.data.verified ? <div className="stack">
      <p className="muted">{help}</p>
      <VerifyProvider provider={provider} task={task} inDialog />
    </div> : <form className="stack" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const password = new FormData(form).get('password');
      void task.run(async () => {
        if (!provider) await verifyAdministrator(password);
        form.reset();
        await command('/admin/security/users/' + person.id + '/reset-mfa');
        complete();
      });
    }}>
      <p className="muted">{help}</p>
      {!provider && <Input label={t('workspace.password')} type="password" name="password" autoComplete="current-password"
        maxLength={256} required autoFocus data-dialog-focus />}
      <Notice {...task} />
      <div className="button-row">
        <button className="btn danger" disabled={task.busy}>{t('mfa.resetFactors')}</button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
      </div>
    </form>}
  </SecurityDialog>;
}
