import {useId, useState} from 'react';
import {externalEmbed, externalLinkUrlSchema, type ExternalLink} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Badge} from '../../ui/components';
import {Icon, type IconName} from '../../ui/icon';

export type ExternalPreviewProps = {
  url: string;
  title: string;
  display?: ExternalLink['display'];
  summary?: string | null;
  peer?: ExternalLink['peer'];
  preview?: {title?: string | null; description?: string | null; siteName?: string | null} | null;
};

const providerIcons = {figma: 'image', loom: 'video', miro: 'board', lucid: 'nodes', drawio: 'workflow', google: 'file'} as const satisfies Record<string, IconName>;

export function ExternalPreview({url, title, display = 'card', summary, preview, peer}: ExternalPreviewProps) {
  const {t} = useText();
  const [frameUrl, setFrameUrl] = useState<string>();
  const frameId = useId();
  const parsed = externalLinkUrlSchema.safeParse(url);
  if (!parsed.success) return <span className="links-invalid-target">{title}</span>;
  const target = new URL(parsed.data);
  const provider = externalEmbed(target.href);
  const embed = display === 'embed' && provider && new URL(provider.url).origin !== window.location.origin ? provider : null;
  const open = !!embed && frameUrl === embed.url;
  const card = display === 'card' || display === 'embed';
  const label = display === 'url' ? target.href : title;
  const site = [preview?.siteName, target.hostname].filter(Boolean).join(' · ');
  return (
    <div className="links-preview" data-display={display}>
      <div className="links-preview-info">
        {display !== 'url' && <span className="links-preview-icon"><Icon name={provider ? providerIcons[provider.provider] : 'link'} /></span>}
        <div className="links-preview-text">
          <a href={target.href} target="_blank" rel="noopener noreferrer">{label}</a>
          {(peer?.title || summary) && display !== 'url' && <p className="links-preview-summary">{peer?.title || summary}</p>}
          {peer?.status && <Badge text={peer.status}/>}
          {card && <>
            <div className="links-preview-site">{site}</div>
            {preview?.title && preview.title !== title && <p>{preview.title}</p>}
            {preview?.description && <p className="links-preview-description">{preview.description}</p>}
          </>}
        </div>
      </div>
      {display === 'embed' && (embed ? <>
        <button className="btn links-embed-toggle" type="button" aria-expanded={open}
          aria-controls={frameId} onClick={() => setFrameUrl(open ? undefined : embed.url)}>
          <Icon name={open ? 'close' : 'screen'} />{t(open ? 'links.embedHide' : 'links.embedShow')}
        </button>
        <div id={frameId} hidden={!open}>
          {open && <iframe className="links-embed" src="/api/links/embed-frame" title={t('links.embedTitle', {title})}
            allow="fullscreen" referrerPolicy="no-referrer" onLoad={event => {
              event.currentTarget.contentWindow?.postMessage({
                type: 'taskcup-external-embed', url: embed.url, title: t('links.embedTitle', {title}),
              }, window.location.origin);
            }} />}
        </div>
      </> : <p className="links-preview-site">{t('links.embedUnavailable')}</p>)}
    </div>
  );
}
