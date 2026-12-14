import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router-dom';
import {
  loginSchema, securityPasswordRenewSchema,
  mfaCodeConfirmationSchema, passkeyLoginRequestSchema, passkeyLoginSchema,
  type MfaLoginStep, type User,
} from '@taskcup/shared';
import {browserSupportsWebAuthn, startAuthentication} from '@simplewebauthn/browser';
import {get, RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {useSitePresentation} from '../admin-settings/presentation';
import {Input, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Authenticator, RecoveryCodes} from './Authenticator';
import {afterLogin} from '../oauth/login-return';
import {SsoLogin} from '../sso/Public';
import {LoginProofStatus, useLoginProof} from './LoginProof';

type Renewal = {step: 'password'; ticket: string};
type MfaStep = Exclude<MfaLoginStep, {step: 'passkey'}>;
type Recovery = {step: 'recovery'; codes: string[]} & ({user: User} | {renewal: Renewal});
type Step = Renewal | MfaLoginStep | Recovery;
type Login = Step | User;
type PasskeyOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];
type PasskeyChallenge = {ticket: string; options: PasskeyOptions};

const maxAutomaticProofs = 2;

export function LoginForm({initialEmail, success, callbackError}: {
  initialEmail: string;
  success?: 'identity.setupDone' | 'identity.passwordSet' | 'sso.signupDone';
  callbackError?: string;
}) {
  const {t} = useText();
  const session = useSession();
  const {settings} = useSitePresentation();
  const navigate = useNavigate();
  const [email, setEmail] = useState(initialEmail);
  const [remember, setRemember] = useState(false);
  const [step, setStep] = useState<Step>();
  const [useRecovery, setUseRecovery] = useState(false);
  const [useTotp, setUseTotp] = useState(false);
  const task = useTask();
  const proof = useLoginProof();
  const form = useRef<HTMLFormElement>(null);
  const automaticProofs = useRef(0);
  const resubmitting = useRef(false);
  const {data: policy} = useResource<{rememberEnabled: boolean}>('/auth/session-policy');
  const rememberEnabled = policy?.rememberEnabled ?? false;

  const [query] = useSearchParams();
  const continuation = useRef(false);
  const {run} = task;
  useEffect(() => {
    if (query.get('sso') !== 'factor' || continuation.current) return;
    continuation.current = true;
    void run(async () => {
      setStep(await get<MfaLoginStep>('/sso/factor'));
      await navigate('/login',{replace:true});
    });
  },[navigate,query,run]);

  function accept(result: Login) {
    if ('step' in result) {
      setStep(result);
      return;
    }
    session.setUser(result);
    void navigate(afterLogin(), {replace:true});
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resubmitting.current) automaticProofs.current = 0;
    resubmitting.current = false;
    const data = new FormData(event.currentTarget);
    const captcha = proof.take();
    let solved = false;
    void task.run(async () => {
      try {
        accept(await send<Login>('/auth/login', 'POST', loginSchema, {
          email, password:data.get('password'), remember:rememberEnabled && remember,
          captcha,
        }));
      } catch (error) {
        if (!(error instanceof RequestError && error.code === 'CAPTCHA_REQUIRED') ||
          automaticProofs.current >= maxAutomaticProofs) throw error;
        automaticProofs.current++;
        solved = await proof.solve(email);
      }
    }).then(() => {
      if (!solved) return proof.reset();
      resubmitting.current = true;
      form.current?.requestSubmit();
      resubmitting.current = false;
    });
  }

  function signInWithPasskey(challenge?: PasskeyChallenge) {
    void task.run(async () => {
      const {ticket, options} = challenge ?? await send<PasskeyChallenge>(
        '/auth/passkey/options', 'POST', passkeyLoginRequestSchema, {remember:rememberEnabled && remember},
      );
      const response = await startAuthentication({optionsJSON:options}).catch(() => {
        throw new RequestError('PASSKEY_BROWSER', 400);
      });
      accept(await send<Login>('/auth/passkey', 'POST', passkeyLoginSchema, {ticket, response}));
    });
  }

  function backToLogin() {
    setStep(undefined);
    setUseRecovery(false);
    setUseTotp(false);
    task.clear();
  }

  function complete(step: Renewal | MfaStep, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      if (step.step === 'password') {
        await send('/auth/password/renew', 'POST', securityPasswordRenewSchema, {ticket:step.ticket, password:data.get('password')});
        setStep(undefined);
        await navigate('/login', {replace:true, state:{message:'identity.passwordSet', email}});
      } else {
        accept(await send<Login>('/auth/mfa/complete', 'POST', mfaCodeConfirmationSchema, {ticket:step.ticket, code:data.get('code')}));
      }
    });
  }

  if (step?.step === 'recovery') return <>
    <h1>{t('mfa.recoveryTitle')}</h1>
    <div className="stack">
      <RecoveryCodes codes={step.codes} />
      <button className="btn primary wide" type="button" onClick={() => accept('user' in step ? step.user : step.renewal)}>
        {t('mfa.recoveryDone')}
      </button>
    </div>
  </>;

  if (step?.step === 'passkey' && !useTotp) {
    const supported = browserSupportsWebAuthn();
    return <>
      <h1>{t('mfa.passkeyConfirmTitle')}</h1>
      <p className="intro">{t(supported ? 'mfa.passkeyConfirmHelp' : 'mfa.passkeysUnavailable')}</p>
      <Notice {...task} />
      <div className="stack">
        {supported && <button className="btn primary wide" type="button" disabled={task.busy} autoFocus
          onClick={() => signInWithPasskey(step)}>{t('mfa.passkeyConfirm')}</button>}
        {step.canUseTotp && <button className="text-btn" type="button" disabled={task.busy} onClick={() => {
          task.clear();
          setUseTotp(true);
        }}>{t('mfa.passkeyUseCode')}</button>}
        <button className="text-btn" type="button" disabled={task.busy} onClick={backToLogin}>{t('identity.goLogin')}</button>
      </div>
    </>;
  }

  if (step) {
    const renewal = step.step === 'password';
    const enrollment = step.step === 'totp-enroll';
    const challenge = step.step === 'passkey' ? {step:'totp' as const, ticket:step.ticket} : step;
    return <>
      <h1>{t(renewal ? 'mfa.renewTitle' : enrollment ? 'mfa.totpSetup' : 'mfa.twoStep')}</h1>
      {!enrollment && <p className="intro">{t(renewal ? 'mfa.renewHelp' : 'mfa.totpPrompt')}</p>}
      <Notice {...task} />
      <form className="stack" key={challenge.step} onSubmit={event => complete(challenge, event)}>
        {renewal ? <Input label={t('identity.newPassword')} autoComplete="new-password" name="password" type="password"
          minLength={10} maxLength={256} required autoFocus /> : <>
          {enrollment && <Authenticator secret={step.secret} uri={step.uri} />}
          <Input key={String(useRecovery)} label={t(useRecovery ? 'mfa.recoveryLabel' : 'mfa.totpCode')}
            name="code" dir="ltr" autoComplete="one-time-code" autoCapitalize="off" spellCheck={false}
            inputMode={useRecovery ? 'text' : 'numeric'} maxLength={useRecovery ? 32 : 6} required autoFocus />
          {!enrollment && <button className="text-btn" type="button" onClick={() => setUseRecovery(value => !value)}>
            {t(useRecovery ? 'mfa.useAuthenticator' : 'mfa.useRecovery')}
          </button>}
        </>}
        <button className="btn primary wide" disabled={task.busy}>{t(renewal ? 'mfa.renewButton' : 'mfa.totpConfirm')}</button>
        {step.step === 'passkey' && <button className="text-btn" type="button" disabled={task.busy} onClick={() => {
          setUseTotp(false);
          setUseRecovery(false);
          task.clear();
        }}>{t('mfa.passkeyConfirm')}</button>}
        <button className="text-btn" type="button" disabled={task.busy} onClick={backToLogin}>{t('identity.goLogin')}</button>
      </form>
    </>;
  }

  return <>
    <h1>{t('identity.login', {name: settings?.name ?? t('workspace.brand')})}</h1>
    <Notice success={success} error={task.error ?? callbackError} />
    <form ref={form} onSubmit={signIn} className="stack">
      <Input label={t('mfa.email')} name="email" type="email" autoComplete="username webauthn"
        maxLength={254} value={email} onChange={event => {
          setEmail(event.target.value);
          proof.reset();
        }} required />
      <Input label={t('workspace.password')} name="password" type="password" autoComplete="current-password"
        maxLength={256} required />
      <LoginProofStatus state={proof.state} />
      {rememberEnabled && <label className="security-check">
        <input type="checkbox" checked={remember} onChange={event => setRemember(event.currentTarget.checked)} />
        {t('mfa.remember')}
      </label>}
      <button className="btn primary wide" disabled={task.busy}>
        {proof.state && !proof.state.solved ? t('mfa.captchaWaiting') : <>{t('identity.signIn')}<Icon name="arrow" /></>}
      </button>
      {browserSupportsWebAuthn() && <button className="btn wide" type="button" disabled={task.busy} onClick={() => signInWithPasskey()}>
        <Icon name="lock" />{t('mfa.passkeySignIn')}
      </button>}
      <Link className="security-auth-link" to="/forgot-password" state={{email}} dir="auto">{t('mfa.forgot')}</Link>
    </form>
    <SsoLogin email={email} />
  </>;
}
