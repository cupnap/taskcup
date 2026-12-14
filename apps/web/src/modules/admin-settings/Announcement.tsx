import {useRef, useState} from 'react';
import {siteBannerReceiptSchema, siteBannerSchema, type SiteBanner} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';

const guestKey = 'taskcup.announcement-dismissed';

export function AnnouncementContent({banner}: {banner: SiteBanner}) {
  // HTML is canonicalized by the server for both preview and publication.
  return banner.format === 'html'
    ? <div className="site-announcement-copy" dangerouslySetInnerHTML={{__html:banner.message}}/>
    : <div className="site-announcement-copy plain">{banner.message}</div>;
}

export function Announcement({banner,revision,signedIn,refresh}: {
  banner:SiteBanner;revision:number;signedIn:boolean;refresh:() => void;
}) {
  const {t} = useText();
  const task = useTask();
  const section = useRef<HTMLElement>(null);
  const [dismissed,setDismissed] = useState(() => {
    try {
      return !signedIn && localStorage.getItem(guestKey) === String(revision);
    } catch {
      return false;
    }
  });
  function dismiss() {
    void task.run(async () => {
      if (signedIn) {
        try {
          await send('/profile/site-announcement','PUT',siteBannerReceiptSchema,{revision});
        } catch (error) {
          refresh();
          throw error;
        }
        refresh();
      } else {
        try { localStorage.setItem(guestKey,String(revision)); } catch { /* In-memory receipt still applies. */ }
      }
      const target = document.getElementById('main') ??
        section.current?.nextElementSibling?.querySelector<HTMLElement>('h1');
      if (target) {
        target.tabIndex = -1;
        target.focus({preventScroll:true});
      }
      setDismissed(true);
    });
  }
  if (dismissed) return null;
  return <section ref={section} className="site-announcement" aria-label={t('admin-settings.announcement')}>
    <AnnouncementContent banner={banner}/>
    {banner.dismissible && <button type="button" className="btn site-announcement-dismiss" disabled={task.busy}
      onClick={dismiss}>{t('admin-settings.dismissAnnouncement')}</button>}
    <Notice error={task.error}/>
  </section>;
}

export function BannerFields({banner,change}: {banner:SiteBanner;change:(banner:SiteBanner) => void}) {
  const {t} = useText();
  const task = useTask();
  const [preview,setPreview] = useState<{draft:SiteBanner;content:SiteBanner}>();
  function edit(changes: Partial<SiteBanner>) {
    setPreview(undefined);
    change({...banner,...changes});
  }
  return <>
    <Field label={t('admin-settings.bannerFormat')}>
      <select value={banner.format ?? 'text'} onChange={event => edit({format:event.target.value === 'html' ? 'html' : 'text'})}>
        <option value="text">{t('admin-settings.text')}</option>
        <option value="html">{t('admin-settings.bannerHTML')}</option>
      </select>
    </Field>
    <Field label={t('admin-settings.message')} hint={banner.format === 'html' ? 'admin-settings.bannerHTMLHint' : undefined}>
      <textarea value={banner.message} onChange={event => edit({message:event.target.value})} rows={5} maxLength={4000} required/>
    </Field>
    <Field label={t('admin-settings.audience')}>
      <select value={banner.audience} onChange={event => edit({audience:event.target.value === 'signed-in' ? 'signed-in' : 'everyone'})}>
        <option value="everyone">{t('admin-settings.everyone')}</option>
        <option value="signed-in">{t('admin-settings.signed-in')}</option>
      </select>
    </Field>
    <label className="site-settings-check">
      <input type="checkbox" checked={!!banner.dismissible} onChange={event => edit({dismissible:event.target.checked})}/>
      <span>{t('admin-settings.allowDismiss')}</span>
    </label>
    <div className="site-settings-actions">
      <button type="button" className="btn" disabled={task.busy || !banner.message.trim()} onClick={() => void task.run(async () => {
        const content = await send<SiteBanner>('/admin/settings/banner/preview','POST',siteBannerSchema,banner);
        setPreview({draft:banner,content});
      })}>{t('admin-settings.preview')}</button>
    </div>
    <Notice error={task.error}/>
    {preview?.draft === banner && <section className="site-announcement site-banner-preview" aria-label={t('admin-settings.bannerPreview')} aria-live="polite">
      <AnnouncementContent banner={preview.content}/>
    </section>}
  </>;
}
