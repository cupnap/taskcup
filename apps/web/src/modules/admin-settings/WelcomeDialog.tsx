import {useEffect, useId, useRef, useState} from 'react';
import type {OnboardingCampaign, SiteSettings} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useSitePresentation} from './presentation';
import './onboarding.css';

export type Welcome = NonNullable<SiteSettings['onboarding']>;
export type WelcomeStep = OnboardingCampaign['steps'][number];

export function WelcomeDialog({welcome, busy, error, preview = false, finish, skip, mediaUrl}: {
  welcome: WelcomeStep & {steps?: WelcomeStep[]};
  busy?: boolean;
  error?: string;
  preview?: boolean;
  finish: () => void;
  skip?: () => void;
  mediaUrl?: (id: string) => string;
}) {
  const {t, number} = useText();
  const {settings} = useSitePresentation();
  const [index, setIndex] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const textId = useId();
  const steps = [welcome, ...(welcome.steps ?? [])];
  const step = steps[index]!;
  const last = index === steps.length - 1;
  const logo = settings?.appearance.logo;
  useEffect(() => {
    const focused = document.activeElement;
    const anchor = focused instanceof HTMLElement && focused !== document.body ? focused : document.getElementById('main');
    const node = dialog.current;
    node?.showModal();
    nextButton.current?.focus();
    return () => {
      node?.close();
      if (anchor?.isConnected) anchor.focus({preventScroll:true});
    };
  }, []);
  function go(next: number) {
    setIndex(next);
    requestAnimationFrame(() => heading.current?.focus());
  }
  return <dialog className="site-onboarding" ref={dialog} aria-labelledby={titleId} aria-describedby={textId}
    onCancel={event => {event.preventDefault(); if (!busy) (skip ?? finish)();}}>
    {logo && <img className="site-brand-image" src={logo} alt=""/>}
    {steps.length > 1 && <div className="site-onboarding-progress">
      {t('admin-settings.onboardingProgress', {current: number(index + 1), total: number(steps.length)})}
    </div>}
    <h2 id={titleId} ref={heading} tabIndex={-1}>{step.title}</h2>
    <p id={textId}>{step.message}</p>
    {mediaUrl && step.imageId && <img className="onboarding-cover" src={mediaUrl(step.imageId)}
      alt={t('admin-settings.previewImage')}/>}
    {mediaUrl && step.videoId && <video key={step.videoId} className="onboarding-cover" controls playsInline
      preload="metadata" src={mediaUrl(step.videoId)} aria-label={t('admin-settings.previewVideo')}/>}
    {step.link && <a className="site-onboarding-link" href={step.link} target="_blank" rel="noopener noreferrer">
      {t('admin-settings.usefulLink')}
    </a>}
    <Notice error={error} />
    <div className="site-settings-actions">
      {index > 0 && <button type="button" className="btn" disabled={busy}
        onClick={() => go(index - 1)}>{t('admin-settings.welcomeBack')}</button>}
      <button type="button" className="btn primary" disabled={busy} ref={nextButton} onClick={() => {
        if (last) finish();
        else go(index + 1);
      }}>{t(last ? preview ? 'workspace.close' : 'admin-settings.onboardingDone' : 'admin-settings.welcomeNext')}</button>
      {skip && <button type="button" className="btn" disabled={busy} onClick={skip}>{t('admin-settings.skipCampaign')}</button>}
    </div>
  </dialog>;
}
