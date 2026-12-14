import {useEffect,useRef,useState} from 'react';
import {Link,useParams} from 'react-router-dom';
import {formSubmissionSchema,formUploadCaptchaHeader,idSchema,type FormAnswers,type formLinkSchema,type formSubmissionResultSchema} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Input,Loading,Logo,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {issuePage} from '../issues/api';
import {LoginProofStatus,useLoginProof} from '../mfa/LoginProof';
import {AnswerFields,showAnswerErrors} from './AnswerFields';
import {formFilePayload,type FormFiles} from './form-files';
import {clearFormReturn,rememberForm} from './login-return';
import {shareFormPath} from './paths';

export function SharedForm() {
  const {id}=useParams();
  const valid=idSchema.safeParse(id);
  return <FormLink key={id} id={valid.success?valid.data:undefined}/>;
}

function FormLink({id}:{id?:string}) {
  const {t,locale}=useText();
  const {user,setAuthLanguage}=useSession();
  const path=id?shareFormPath(id):null;
  const resource=useResource<ReturnType<typeof formLinkSchema.parse>>(path);
  const signedIn=!!user&&!user.anonymous;
  const unavailable=!id || resource.error==='NOT_FOUND'||resource.error==='UNAUTHENTICATED';
  useEffect(()=>{
    if (resource.data || signedIn) clearFormReturn();
  },[resource.data,signedIn]);
  return <div className="forms-public">
    <header className="forms-public-header">
      <Logo/>
      {!signedIn&&<LocaleSelect value={locale} aria-label={t('identity.language')} onChange={setAuthLanguage}/>}
    </header>
    <main className="forms-public-main">
      {unavailable?<section className="forms-public-card" aria-labelledby="form-unavailable">
        <h1 id="form-unavailable">{t('forms.unavailable')}</h1>
        <p className="muted">{t('forms.unavailableHint')}</p>
        {id&&!signedIn&&<div className="forms-actions">
          <p className="muted">{t('forms.signInHint')}</p>
          <Link to="/login" className="btn primary" onClick={()=>rememberForm(id)}>{t('identity.signIn')}</Link>
        </div>}
      </section>:resource.error?<section className="forms-public-card">
        <Notice error={resource.error}/>
        <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
      </section>:resource.data&&path?<Intake key={resource.data.version} form={resource.data} path={path} refresh={resource.refresh}/>:<Loading/>}
    </main>
  </div>;
}

function Intake({form,path,refresh}:{form:ReturnType<typeof formLinkSchema.parse>;path:string;refresh:()=>void}) {
  const {t}=useText();
  const [answers,setAnswers]=useState<FormAnswers>({});
  const [files,setFiles]=useState<FormFiles>({});
  const [validation,setValidation]=useState<string>();
  const [sent,setSent]=useState<ReturnType<typeof formSubmissionResultSchema.parse>>();
  const heading=useRef<HTMLHeadingElement>(null);
  const task=useTask();
  const proof=useLoginProof(path+'/captcha');
  const isPublic=form.access==='public';
  useEffect(()=>{if (sent) heading.current?.focus();},[sent]);

  if (sent) return <section className="forms-public-card" aria-labelledby="form-complete">
    <span className="forms-complete-icon"><Icon name="checkSquare"/></span>
    <h1 id="form-complete" ref={heading} tabIndex={-1}>{t('forms.submitted')}</h1>
    <p className="muted">{t('forms.submittedHint')}</p>
    {sent.issueKey&&<Link className="btn" to={issuePage(sent.issueKey)}>{t('forms.issueLink')}<Icon name="arrow"/></Link>}
  </section>;
  return <section className="forms-public-card" aria-labelledby="form-name">
    <h1 id="form-name">{form.name}</h1>
    {form.description&&<p className="forms-description muted">{form.description}</p>}
    <form className="forms-stack" onSubmit={event=>{
      event.preventDefault();
      if (task.busy) return;
      const input=new FormData(event.currentTarget);
      const error=showAnswerErrors(form.fields,answers,true,files);
      setValidation(error?.label);
      if (error) return;
      void task.run(async()=>{
        try {
          if (isPublic && !await proof.solve()) return;
          const captcha=proof.take();
          const submission={version:form.version,answers,email:isPublic?input.get('email'):undefined};
          const payload=formFilePayload(form.fields,answers,files,()=>formSubmissionSchema.parse(submission));
          setSent(payload
            ? await command<ReturnType<typeof formSubmissionResultSchema.parse>>(path+'/submit-with-files','POST',payload,
              captcha&&{[formUploadCaptchaHeader]:JSON.stringify(captcha)})
            : await send<ReturnType<typeof formSubmissionResultSchema.parse>>(path,'POST',formSubmissionSchema,{...submission,captcha}));
        } finally { proof.reset(); }
      });
    }}>
      <fieldset className="forms-stack forms-fieldset" disabled={task.busy}>
        {isPublic&&<Input label={t('forms.email')} name="email" type="email" maxLength={254} autoComplete="email" required/>}
        <AnswerFields fields={form.fields} answers={answers} files={files} changeFiles={(id,value)=>{
          setFiles(previous=>({...previous,[id]:value}));
          setValidation(undefined);
        }} change={(id,value)=>{
          setAnswers(previous=>({...previous,[id]:value}));
          setValidation(undefined);
        }}/>
      </fieldset>
      <LoginProofStatus state={proof.state} posting/>
      {validation&&<p role="alert" className="notice error">{t('forms.checkAnswer',{name:validation})}</p>}
      <Notice error={task.error}/>
      <div className="forms-actions">
        {task.error==='FORM_CONFLICT'&&<button type="button" className="btn" onClick={refresh}>{t('workspace.retry')}</button>}
        <button type="submit" className="btn primary" disabled={task.busy}>{t(task.busy&&isPublic?'mfa.captchaWaiting':'forms.submit')}</button>
      </div>
    </form>
  </section>;
}
