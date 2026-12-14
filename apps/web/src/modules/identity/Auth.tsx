import {acceptSchema, forgotPasswordSchema, tokenSchema, webSetupSchema} from '@taskcup/shared';
import {Fragment, useState, type FormEvent} from 'react';
import {Link, Navigate, useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import {send} from '../../client';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {features} from '../../registry';
import {Field, Input, Logo, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {afterLogin} from '../oauth/login-return';
import {LoginForm} from '../mfa/Login';
import {SiteAnnouncement, usePageTitle} from '../admin-settings/presentation';

import {SignupForm, ssoCallbackError} from '../sso/Public';
import {useSiteAccessRequests} from './AccessRequests';

type Mode = 'setup' | 'login' | 'invite' | 'reset' | 'forgot' | 'signup';
const headings = {
  setup: 'identity.setup',
  login: 'identity.signIn',
  signup: 'sso.signupLink',
  invite: 'identity.acceptInvite',
  reset: 'identity.resetPassword',
  forgot: 'mfa.forgotTitle',
} as const;
const buttons = {
  setup: 'identity.createAdmin',
  invite: 'identity.acceptInvite',
  reset: 'identity.resetPassword',
  forgot: 'mfa.sendReset',
} as const;
const help = {
  setup: 'identity.setupHelp',
  invite: 'identity.inviteHelp',
  reset: 'identity.resetHelp',
  forgot: 'mfa.forgotHelp',
} as const;

export function Auth({mode}: {mode: Mode}) {
  const {t, locale} = useText();
  const session = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const location = useLocation();
  const state = location.state as {email?: string; message?: unknown} | null;
  const [email, setEmail] = useState(state?.email ?? '');
  const task = useTask();
  const siteAccess = useSiteAccessRequests(mode === 'login' && !session.required && (!session.user || !!session.user.anonymous));
  const callbackError = mode === 'login' ? ssoCallbackError(params) : undefined;
  const signedIn = !!session.user && !session.user.anonymous;
  usePageTitle(t(mode === 'login' && signedIn && callbackError ? 'mfa.adminVerify' : headings[mode]));
  if (mode === 'setup' && !session.required) return <Navigate replace to="/login" />;
  if (session.required && mode !== 'setup') return <Navigate replace to="/setup" />;
  if (session.user && !session.user.anonymous && !callbackError && (mode === 'login' || mode === 'signup')) return <Navigate replace to={afterLogin()} />;

  const isLink = mode === 'invite' || mode === 'reset';
  const setupDisabled = mode === 'setup' && !session.webSetupEnabled;
  const token = params.get('token');
  const valid = !isLink || tokenSchema.safeParse(token).success;
  const loginNotice = state?.message === 'identity.setupDone' || state?.message === 'identity.passwordSet' || state?.message === 'sso.signupDone'
    ? state.message : undefined;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void task.run(async () => {
      if (mode === 'setup') {
        await send('/auth/setup', 'POST', webSetupSchema, {...values, language: locale});
        session.setRequired(false);
        await navigate('/login', {replace:true, state:{message:'identity.setupDone', email}});
      } else if (mode === 'forgot') {
        await send('/auth/forgot-password', 'POST', forgotPasswordSchema, values);
      } else if (isLink) {
        await send(mode === 'invite' ? '/invites/accept' : '/auth/reset', 'POST', acceptSchema, {...values, token});
        session.setUser(null);
        await navigate('/login', {replace:true, state:{message:'identity.passwordSet'}});
      }
    }, mode === 'forgot' ? 'mfa.resetQueued' : undefined);
  }
  return <main className="auth-page">
    <header className="auth-header">
      <Logo />
      {(mode !== 'setup' || setupDisabled) && (!session.user || session.user.anonymous) && <LocaleSelect value={locale} aria-label={t('identity.language')}
        onChange={session.setAuthLanguage} />}
    </header>
    <SiteAnnouncement signedIn={signedIn}/>
    {features.map((feature,index)=><Fragment key={index}>{feature.announcementSlot}</Fragment>)}
    <section className="auth-card">
      <span className="auth-symbol"><Icon name={mode === 'login' ? 'layers' : mode === 'setup' ? 'settings' : 'lock'} /></span>
      {mode === 'signup' ? <SignupForm initialEmail={email} /> : mode === 'login' ? (
        session.user && !session.user.anonymous && callbackError ? <>
          <h1>{t('mfa.adminVerify')}</h1>
          <Notice error={callbackError} />
          <Link className="btn wide" to="/projects">{t('workspace.allProjects')}</Link>
        </> : <><LoginForm initialEmail={email} success={loginNotice} callbackError={callbackError} />
          {siteAccess.data?.available && <div className="security-auth-links"><Link to="/request-access">{t('identity.requestAccess')}</Link></div>}
          {session.user?.anonymous && <Link to="/projects">{t('identity.viewPublic')}</Link>}</>
      ) : <>
        <h1>{t(headings[mode])}</h1>
        {valid && !setupDisabled && <p className="intro">{t(help[mode])}</p>}
        <Notice {...task} error={setupDisabled ? 'SETUP_DISABLED' : task.error} />
        {valid && !setupDisabled && !task.success && <form className="stack" onSubmit={submit}>
          {mode === 'setup' && <Field label={t('identity.setupLanguage')}>
            <LocaleSelect value={locale} onChange={session.setAuthLanguage} />
          </Field>}
          {mode === 'setup' && <Input label={t('identity.setupCode')} name="setupCode" type="password" dir="ltr"
            defaultValue={session.setupCode} autoComplete="off" spellCheck={false} required />}
          {mode === 'setup' && <Input label={t('workspace.name')} name="name" autoComplete="name" maxLength={120} required />}
          {!isLink && <Input label={t(mode === 'forgot' ? 'mfa.email' : 'workspace.email')} name="email" type="email" autoComplete="username"
            maxLength={254} value={email} onChange={event => setEmail(event.target.value)} required />}
          {mode !== 'forgot' && <Input
            label={t(mode === 'setup' ? 'workspace.password' : mode === 'invite' ? 'identity.choosePassword' : 'identity.newPassword')}
            name="password" type="password" autoComplete="new-password" minLength={10} maxLength={256} required
            hint={mode === 'setup' ? 'identity.passwordHelp' : undefined} />}
          <button className="btn primary wide" disabled={task.busy}>{t(buttons[mode])}<Icon name="arrow" /></button>
        </form>}
        {!valid && <p className="notice error" role="alert">{t(mode === 'reset' ? 'mfa.invalidResetLink' : 'identity.invalidLink')}</p>}
        {(mode === 'forgot' || (mode === 'reset' && task.error === 'LINK_INVALID') || !valid) && <div className="security-auth-links">
          {mode === 'reset' && <Link to="/forgot-password">{t('mfa.requestResetAgain')}</Link>}
          <Link to="/login" state={{email}}>{t('identity.goLogin')}</Link>
        </div>}
      </>}
    </section>
  </main>;
}
