import {useId, useRef, useState} from 'react';
import {siteOnboardingSchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {WelcomeDialog, type Welcome, type WelcomeStep} from './WelcomeDialog';

export function WelcomeEditor({value, change}: {value: Welcome; change: (value: Welcome) => void}) {
  const {t, number} = useText();
  const [preview, setPreview] = useState<Welcome>();
  const [error, setError] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const section = useId();
  const additional = value.steps ?? [];

  function changeAdditional(steps: WelcomeStep[]) {
    change({...value, steps: steps.length ? steps : undefined});
  }

  function openPreview() {
    const parsed = siteOnboardingSchema.safeParse(value);
    if (!parsed.success) {
      setError('INVALID_INPUT');
      return;
    }
    setError(undefined);
    setPreview(parsed.data);
  }

  return <div className="site-welcome-fields">
    <fieldset className="site-welcome-step">
      <legend>{t('admin-settings.welcomeStep', {number: number(1)})}</legend>
      <WelcomeStepFields step={value} change={step => change({...value, ...step})}/>
    </fieldset>
    {additional.map((step, index) => <fieldset className="site-welcome-step" key={index} id={section + '-' + index}>
      <legend>{t('admin-settings.welcomeStep', {number: number(index + 2)})}</legend>
      <WelcomeStepFields step={step} change={edited => changeAdditional(additional.map((value, at) => at === index ? edited : value))}/>
      <button type="button" className="btn" onClick={() => changeAdditional(additional.filter((_, at) => at !== index))}>
        {t('admin-settings.removeStep', {number: number(index + 2)})}
      </button>
    </fieldset>)}
    <Notice error={error}/>
    <div className="site-settings-actions">
      {additional.length < 2 && <button type="button" className="btn" onClick={() => {
        changeAdditional([...additional, {title: '', message: ''}]);
        requestAnimationFrame(() => document.getElementById(section + '-' + additional.length)?.querySelector('input')?.focus());
      }}>{t('admin-settings.addStep')}</button>}
      <button ref={opener} type="button" className="btn" onClick={openPreview}>{t('admin-settings.preview')}</button>
    </div>
    {preview && <WelcomeDialog welcome={preview} preview finish={() => {
      setPreview(undefined);
      requestAnimationFrame(() => opener.current?.focus());
    }}/>}
  </div>;
}

export function WelcomeStepFields({step, change}: {step: WelcomeStep; change: (step: WelcomeStep) => void}) {
  const {t} = useText();
  return <>
    <Input label={t('admin-settings.onboardingTitle')} maxLength={120} required value={step.title}
      onChange={event => change({...step, title: event.target.value})}/>
    <Field label={t('admin-settings.onboardingMessage')}>
      <textarea maxLength={4000} rows={4} required value={step.message}
        onChange={event => change({...step, message: event.target.value})}/>
    </Field>
    <Input label={t('admin-settings.welcomeLink')} inputMode="url" maxLength={2048} hint="admin-settings.welcomeLinkHint"
      value={step.link ?? ''} onChange={event => change({...step, link: event.target.value.trim() || undefined})}/>
  </>;
}
