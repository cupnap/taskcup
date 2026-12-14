import {useEffect, useState} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import {command, RequestError} from '../../client';
import {useText} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {LoginProofStatus, useLoginProof} from '../mfa/LoginProof';
import type {Discovery} from './types';

const callbackCodes = new Set([
  'DIRECTORY_SIGN_IN_REJECTED','SSO_CANCELLED','SSO_UNAVAILABLE','SSO_SIGNUP_CLOSED','SSO_INVITE_DOMAIN','SSO_REQUIRED','SSO_REJECTED',
]);

export function ssoCallbackError(params:URLSearchParams) {
  if (params.get('sso') !== 'error') return undefined;
  const code = params.get('code') ?? '';
  return callbackCodes.has(code) ? code : 'SSO_REJECTED';
}

export function redirectToProvider(url:string) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new RequestError('SSO_REJECTED',400);
  window.location.assign(target.href);
}

type DirectorySignIn = {items:{id:string;name:string;provider:'kerberos'|'crowd'}[]};

export function SsoLogin({email}: {email:string}) {
  const {t} = useText();
  const task = useTask();
  const [domain,setDomain] = useState('');
  const candidate = /^[^@\s]+@([^@\s]+\.[^@\s]+)$/.exec(email.trim())?.[1]?.toLowerCase() ?? '';
  useEffect(() => {
    const timer = setTimeout(() => setDomain(candidate),300);
    return () => clearTimeout(timer);
  },[candidate]);
  const discovery = useResource<Discovery>('/sso/discovery' + (domain ? '?' + new URLSearchParams({domain}) : ''));
  const directory = useResource<DirectorySignIn>('/directory-sync/sign-in');
  const methods = directory.data?.items ?? [];
  const providers = discovery.data?.providers ?? [];
  const signup = discovery.data && discovery.data.signup!=='closed';
  if (!methods.length && !providers.length && !signup) return <Notice error={discovery.error} />;
  return <section className="sso-login" aria-label={t('sso.organization')}>
    <Notice error={task.error} />
    {providers.map(provider => <button className="btn wide" key={provider.id} type="button"
      disabled={task.busy} onClick={() => void task.run(async () => {
        const {url} = await command<{url:string}>(`/sso/${provider.protocol}/${provider.id}/start`);
        redirectToProvider(url);
      })}>{t('sso.signInWith',{name:provider.name})}</button>)}
    {methods.map(method=><a key={method.id} className="btn wide"
      href={`/api/directory-sync/${method.provider==='kerberos'?'windows':'crowd'}/${encodeURIComponent(method.id)}`}>
      {t(method.provider==='kerberos'?'directory-sync.signInWindows':'directory-sync.signInCrowd',{name:method.name})}
    </a>)}
    {signup && <Link className="security-auth-link" state={{email}} to="/signup">{t('sso.signupLink')}</Link>}
  </section>;
}

export function SignupForm({initialEmail}: {initialEmail:string}) {
  const {t} = useText();
  const navigate = useNavigate();
  const discovery = useResource<Discovery>('/sso/discovery');
  const [email,setEmail] = useState(initialEmail);
  const [confirm,setConfirm] = useState(false);
  const proof = useLoginProof('/sso/signup/captcha');
  const task = useTask();
  return <>
    <h1>{t(confirm ? 'sso.confirmEmail' : 'sso.signupLink')}</h1>
    <Notice error={task.error ?? discovery.error} />
    {!discovery.data && !discovery.error && <Loading />}
    {discovery.data?.signup === 'closed' && <p className="intro">{t('sso.signupClosed')}</p>}
    {discovery.data && discovery.data.signup !== 'closed' && (confirm ? <>
      <p className="intro">{t('sso.sentTo',{email})}</p>
      <form key="confirm" className="stack" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void task.run(async () => {
          await command('/sso/signup/confirm','POST',{email,code:data.get('code'),name:data.get('name'),password:data.get('password')});
          await navigate('/login',{replace:true,state:{email,message:'sso.signupDone'}});
        });
      }}>
        <Input label={t('mfa.tokenCode')} name="code" dir="ltr" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" maxLength={8} required autoFocus />
        <Input label={t('workspace.name')} name="name" autoComplete="name" maxLength={120} required />
        <Input label={t('identity.choosePassword')} type="password" name="password" autoComplete="new-password"
          minLength={10} maxLength={256} required />
        <button className="btn primary wide" disabled={task.busy}>{t('sso.signupLink')}</button>
        <button type="button" className="text-btn" disabled={task.busy} onClick={() => {setConfirm(false);task.clear();}}>
          {t('sso.changeEmail')}
        </button>
      </form>
    </> : <>
      <p className="intro">{t(discovery.data.signup === 'approved' ? 'sso.approvedHelp' : 'sso.signupHelp')}</p>
      <form key="request" className="stack" onSubmit={event => {
        event.preventDefault();
        void task.run(async () => {
          try {
            if (!await proof.solve(email)) return;
            await command('/sso/signup','POST',{email,captcha:proof.take()});
            setConfirm(true);
          } finally { proof.reset(); }
        });
      }}>
        <Input label={t('mfa.email')} value={email} onChange={event => setEmail(event.target.value)}
          type="email" autoComplete="email" maxLength={254} required disabled={task.busy} autoFocus />
        <LoginProofStatus state={proof.state} />
        <button className="btn primary wide" disabled={task.busy}>{t(task.busy ? 'mfa.captchaWaiting' : 'sso.sendCode')}</button>
      </form>
    </>)}
    <div className="security-auth-links"><Link to="/login" state={{email}}>{t('identity.goLogin')}</Link></div>
  </>;
}
