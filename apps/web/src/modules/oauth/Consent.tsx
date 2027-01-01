import {useEffect,useId,useState} from 'react';
import {Link,useLocation,useNavigate} from 'react-router-dom';
import {command,RequestError} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Avatar,Loading,Logo,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {AdminGate} from '../mfa/AdminGate';
import {TokenVerification} from '../mfa/TokenVerification';
import {consentedScopes,consentProblem,type ConsentChoice} from './consent-scopes';
import {ConsentScopes} from './ConsentScopes';
import {clearConsent,rememberConsent} from './login-return';
import type {OAuthScope} from './model';

type RequestDetails={name:string;anonymousRegistration:boolean;unverified:boolean;scopes:OAuthScope[];redirect_uri:string;resource?:string;clientHost?:string;review_token:string};

export function Consent() {
  const {user}=useSession();
  const {search}=useLocation();
  const navigate=useNavigate();
  const signedIn=!!user&&!user.anonymous;
  useEffect(()=>{
    if (!signedIn) {
      rememberConsent(search);
      void navigate('/login',{replace:true});
    } else clearConsent();
  },[signedIn,navigate,search]);
  return <main className="auth-page oauth-auth"><header className="auth-header"><Logo/></header>
    <section className="auth-card oauth-consent" aria-labelledby="oauth-request">
      <span className="auth-symbol"><Icon name="shield"/></span>
      <AdminGate adminPage={false}><ConsentRequest key={search} search={signedIn?search:null}/></AdminGate>
    </section>
  </main>;
}

function ConsentRequest({search}:{search:string|null}) {
  const {t}=useText();
  const details=useResource<RequestDetails>(search===null?null:'/oauth/consent'+search);
  const host=details.data?.anonymousRegistration?new URL(details.data.redirect_uri).host:undefined;
  return <>
    {host&&<p className="oauth-host-label">{t('oauth.returnHost')}</p>}
    <h1 id="oauth-request">{host?<bdi dir="ltr">{host}</bdi>:t('oauth.consent')}</h1>
    {search===null?<Loading/>:<Decision search={search} details={details}/>}
  </>;
}

function Decision({search,details}:{search:string;details:ReturnType<typeof useResource<RequestDetails>>}) {
  const {user,signOut}=useSession();
  const {t}=useText();
  const task=useTask();
  const [verify,setVerify]=useState(false);
  const [changed,change]=useState<ConsentChoice>();
  const problemId=useId();
  const requested=details.data?.scopes??[];
  const choice=changed??{kept:requested,projects:'all'};
  const problem=consentProblem(requested,choice);
  const loginRequired=details.error==='OAUTH_LOGIN_REQUIRED'||task.error==='OAUTH_LOGIN_REQUIRED';
  function decide(allow:boolean) {
    void task.run(async()=>{
      try {
        const scopes=consentedScopes(requested,choice);
        const narrowed=allow&&requested.some(scope=>!scopes.includes(scope));
        const {url}=await command<{url:string}>(narrowed?'/oauth/consent/narrowed':'/oauth/consent','POST',{
          ...Object.fromEntries(new URLSearchParams(search)),review_token:details.data?.review_token,...narrowed?{scopes}:{allow}});
        window.location.assign(url);
      } catch (error) {
        if (error instanceof RequestError&&error.code==='TOKEN_VERIFICATION_REQUIRED') setVerify(true);
        else throw error;
      }
    });
  }
  if (!user) return <Loading/>;
  if (loginRequired) return <div className="oauth-form">
    <Notice error="OAUTH_LOGIN_REQUIRED"/>
    <button className="btn primary" disabled={task.busy} onClick={()=>void task.run(signOut)}>{t('identity.signIn')}</button>
  </div>;
  if(details.error==='OAUTH_CLIENT_METADATA') return <><Notice error={details.error}/>
    <Link to="/projects">{t('workspace.allProjects')}</Link></>;
  if(details.error) return <><p className="notice error" role="alert">{t('oauth.invalid')}</p>
    <Link to="/projects">{t('workspace.allProjects')}</Link></>;
  if(!details.data) return <Loading/>;
  const {name,redirect_uri,resource,clientHost}=details.data;
  const local=details.data.anonymousRegistration&&['localhost','127.0.0.1','[::1]'].includes(new URL(redirect_uri).hostname);
  return <div className="oauth-decision">
    <div>{details.data.anonymousRegistration
      ? <p>{t('oauth.openQuote')}<bdi>{name}</bdi>{t('oauth.closeQuote')}</p>
      : <h2>{name}</h2>}
      <p className="muted">{t('oauth.request')}</p>
    </div>
    {details.data.unverified&&<div className="notice oauth-client-review">
      <strong>{t('oauth.unverifiedClient')}</strong>
    </div>}
    <div className="oauth-account"><Avatar name={user.name}/><div><small>{t('oauth.signedIn')}</small><strong>{user.name}</strong><span>{user.email}</span></div></div>
    <ConsentScopes requested={requested} choice={choice} change={change}/>
    {clientHost&&<div className="oauth-value"><span>{t('oauth.clientHost')}</span><code>{clientHost}</code></div>}
    {resource&&<div className="oauth-value"><span>{t('oauth.resource')}</span><code>{resource}</code></div>}
    <div className="oauth-value"><span>{t('oauth.returns')}</span><code>{redirect_uri}</code></div>
    {local&&<p className="muted">{t('oauth.localReturn')}</p>}
    <Notice {...task}/>
    {task.error==='OAUTH_REVIEW_EXPIRED'&&<button className="btn" type="button" onClick={()=>{task.clear();details.refresh();}}>{t('workspace.retry')}</button>}
    {verify&&<TokenVerification close={()=>setVerify(false)} confirmed={()=>setVerify(false)}/>}
    <p className="oauth-problem" id={problemId} role="status">{problem&&t(problem)}</p>
    <div className="button-row"><button type="button" className="btn primary" aria-describedby={problem&&problemId}
      disabled={task.busy||!!problem||task.error==='OAUTH_REVIEW_EXPIRED'} onClick={()=>decide(true)}>{t('oauth.allow')}</button>
      <button type="button" className="btn" disabled={task.busy||task.error==='OAUTH_REVIEW_EXPIRED'} onClick={()=>decide(false)}>{t('oauth.deny')}</button></div>
  </div>;
}
