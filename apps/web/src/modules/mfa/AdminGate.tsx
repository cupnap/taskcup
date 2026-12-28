import {Fragment, useCallback, useEffect, useRef, useState, type ReactNode} from 'react';
import {Link, useLocation} from 'react-router-dom';
import {adminVerificationSchema} from '@taskcup/shared';
import {command, send, type AdminVerificationRequest} from '../../client';
import {useText} from '../../i18n';
import {Input, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {redirectToProvider} from '../sso/Public';
import type {Idp} from '../sso/types';
import {SecurityDialog} from './Dialog';

type VerificationStatus = {required: boolean; verified: boolean; provider?:Idp|null};
const endpoint = '/auth/admin/verify';

export function verifyAdministrator(password: unknown) {
  return send<void>(endpoint, 'POST', adminVerificationSchema, {password});
}

export function useAdminVerification(enabled = true) {
  return useResource<VerificationStatus>(enabled ? endpoint : null);
}

export function AdminGate({adminPage, children}: {adminPage: boolean; children: ReactNode}) {
  const {t} = useText();
  const [request, setRequest] = useState<{readOnly: boolean}>();
  const status = useAdminVerification(adminPage || !!request);
  const [verifiedHere, setVerifiedHere] = useState<boolean>();
  const [version, refreshContent] = useState(0);
  const task = useTask();
  const waiting = useRef<((verified: boolean) => void)[]>([]);
  const settle = useCallback((verified: boolean) => {
    const pending = waiting.current.splice(0);
    pending.forEach(resume => resume(verified));
    return pending.length > 0;
  }, []);
  useEffect(() => {
    function requireVerification(event: Event) {
      const next = (event as CustomEvent<AdminVerificationRequest>).detail;
      if (next.settle) {
        event.preventDefault();
        waiting.current.push(next.settle);
      }
      setRequest(previous => ({readOnly:previous?.readOnly === true || next.readOnly}));
      setVerifiedHere(false);
    }
    window.addEventListener('taskcup:admin-verification', requireVerification);
    return () => {
      window.removeEventListener('taskcup:admin-verification', requireVerification);
      settle(false);
    };
  }, [settle]);

  function unlocked() {
    setVerifiedHere(true);
    const resumed = settle(true);
    if (request?.readOnly && !resumed) refreshContent(value => value + 1);
    setRequest(undefined);
    status.refresh();
  }

  function cancel() {
    setRequest(undefined);
    settle(false);
  }

  if (adminPage && status.error) return <>
    <Notice error={status.error} />
    <button className="btn" type="button" onClick={status.refresh}>{t('workspace.retry')}</button>
  </>;
  if (adminPage && !status.data) return <Loading />;
  if (adminPage && status.data?.required && !(verifiedHere ?? status.data.verified) && !request) {
    return <>
      <Title title={t('mfa.adminVerify')} />
      <section className="panel form-column">
        {status.data.provider ? <VerifyProvider provider={status.data.provider} /> : <VerifyPassword complete={unlocked} />}
      </section>
    </>;
  }

  return <>
    {adminPage && status.data?.required && !request && <div className="security-admin-toolbar">
      <Notice {...task} />
      <button className="text-btn" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
        await command(endpoint, 'DELETE');
        setVerifiedHere(false);
        status.refresh();
      })}>{t('mfa.adminEnd')}</button>
    </div>}
    <Fragment key={version}>{children}</Fragment>
    {request && <VerifyDialog status={status} cancel={cancel} complete={unlocked} />}
  </>;
}

function VerifyDialog({complete, cancel, status}: {
  complete: () => void; cancel: () => void; status:ReturnType<typeof useAdminVerification>;
}) {
  const {t} = useText();
  const task = useTask();
  return <SecurityDialog title={t('mfa.adminVerify')} close={cancel} busy={task.busy}>
    {status.error ? <>
      <Notice error={status.error} />
      <button className="btn" type="button" onClick={status.refresh}>{t('workspace.retry')}</button>
    </> : !status.data ? <Loading /> : status.data.provider
      ? <VerifyProvider provider={status.data.provider} task={task} inDialog />
      : <VerifyPassword complete={complete} task={task} inDialog />}
  </SecurityDialog>;
}

export function VerifyProvider({provider, task:provided, inDialog}: {
  provider:Idp; task?:ReturnType<typeof useTask>; inDialog?:boolean;
}) {
  const {t} = useText();
  const {pathname,search,hash} = useLocation();
  const local = useTask();
  const task = provided ?? local;
  return <div className="stack">
    <p className="muted">{t('mfa.adminVerifyProviderHelp')}</p>
    <Notice {...task} />
    <div className="button-row">
      <button className="btn primary provider-verify-button" type="button" disabled={task.busy} autoFocus data-dialog-focus onClick={() => void task.run(async () => {
        const {url} = await command<{url:string}>(`/sso/${provider.protocol}/${provider.id}/reauth`,'POST',{returnTo:pathname+search+hash});
        redirectToProvider(url);
      })}>{t('mfa.adminVerifyProvider',{name:provider.name})}</button>
      {!inDialog && <Link to="/projects">{t('workspace.allProjects')}</Link>}
    </div>
  </div>;
}

function VerifyPassword({complete, task: provided, inDialog}: {
  complete: () => void;
  task?: ReturnType<typeof useTask>;
  inDialog?: boolean;
}) {
  const {t} = useText();
  const local = useTask();
  const task = provided ?? local;
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const password = new FormData(form).get('password');
    void task.run(async () => {
      await verifyAdministrator(password);
      form.reset();
      complete();
    });
  }}>
    <p className="muted">{t('mfa.adminVerifyHelp')}</p>
    <Input label={t('workspace.password')} type="password" name="password"
      autoComplete="current-password" maxLength={256} required autoFocus data-dialog-focus />
    <Notice {...task} />
    <div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('mfa.adminVerifyButton')}</button>
      {!inDialog && <Link to="/projects">{t('workspace.allProjects')}</Link>}
    </div>
  </form>;
}
