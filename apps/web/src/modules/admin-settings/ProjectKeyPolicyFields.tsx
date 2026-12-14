import {useEffect, useState} from 'react';
import {
  maxProjectKeyLength, maxProjectKeyPatternLength, projectKeyExpression, projectKeyPolicySchema,
  type Page, type ProjectKeyConflict, type ProjectKeyPolicy,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {codeOf, useTask} from '../../ui/hooks';
import './project-key-policy.css';

const previewPath = '/admin/settings/project-keys/preview';

function preview(policy: ProjectKeyPolicy, cursor?: string) {
  const params = new URLSearchParams({limit:'20', ...(cursor && {cursor})});
  return send<Page<ProjectKeyConflict>>(previewPath + '?' + params, 'POST', projectKeyPolicySchema, policy);
}

type Result = {
  request: string;
  found?: Page<ProjectKeyConflict>;
  error?: string;
};

export function ProjectKeyPolicyFields({value,onChange}: {
  value: ProjectKeyPolicy;
  onChange: (policy: ProjectKeyPolicy) => void;
}) {
  const {t} = useText();
  const {projectKeyFormat,projectKeyPattern,projectKeyMaxLength} = value;
  const [result,setResult] = useState<Result>();
  const [attempt,setAttempt] = useState(0);
  const more = useTask();
  const request = JSON.stringify([projectKeyFormat,projectKeyPattern,projectKeyMaxLength,attempt]);
  const valid = projectKeyPolicySchema.safeParse({projectKeyFormat,projectKeyPattern,projectKeyMaxLength}).success;
  useEffect(() => {
    const candidate = {projectKeyFormat,projectKeyPattern,projectKeyMaxLength};
    if (!valid) return;
    let active = true;
    const timer = setTimeout(() => {
      void preview(candidate).then(
        found => {if (active) setResult({request,found});},
        error => {if (active) setResult({request,error:codeOf(error)});},
      );
    },350);
    return () => {active = false; clearTimeout(timer);};
  },[valid,request,projectKeyFormat,projectKeyPattern,projectKeyMaxLength]);

  const current = result?.request === request ? result : undefined;
  function loadMore() {
    const cursor = current?.found?.nextCursor;
    if (!cursor || more.busy) return;
    void more.run(async () => {
      const found = await preview({projectKeyFormat,projectKeyPattern,projectKeyMaxLength},cursor);
      setResult(before => {
        if (before?.request !== request || !before.found) return before;
        return {request,found:{...found,items:[...before.found.items,...found.items]}};
      });
    });
  }

  return <>
    <Input dir="ltr" label={t('projects.keyExpression')} hint="projects.keyExpressionHelp" maxLength={maxProjectKeyPatternLength}
      required value={projectKeyExpression(value)}
      onChange={event => onChange({...value,projectKeyPattern:event.target.value})}/>
    <Input label={t('projects.keyMax')} type="number" min={2} max={maxProjectKeyLength} required value={projectKeyMaxLength || ''}
      onChange={event => onChange({...value,projectKeyMaxLength:Number(event.target.value)})}/>
    <div className="site-project-key-preview" aria-live="polite">
      {valid && !current && <Loading/>}
      {current?.error === 'INVALID_INPUT' &&
        <p className="notice error" role="alert">{t('projects.invalidKeyExpression')}</p>}
      {current?.error && current.error !== 'INVALID_INPUT' && <>
        <Notice error={current.error}/>
        <button className="btn" type="button" onClick={() => setAttempt(attempt+1)}>{t('workspace.retry')}</button>
      </>}
      {current?.found && <>
        <p>{t(current.found.items.length ? 'projects.keyPreserved' : 'projects.keysCompatible')}</p>
        {!!current.found.items.length && <ul>{current.found.items.map(({id,key}) => <li key={id}><code dir="ltr">{key}</code></li>)}</ul>}
        <Notice error={more.error}/>
        {current.found.nextCursor && <button type="button" className="btn" disabled={more.busy} onClick={loadMore}>
          {t('workspace.more')}
        </button>}
      </>}
    </div>
  </>;
}
