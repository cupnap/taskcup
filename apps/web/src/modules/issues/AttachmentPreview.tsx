import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentArchive, IssueAttachment } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { escapeMarkup, frameDocument, frameUrl, openFrame } from './attachment-frame';
import { IssueDialog } from './common';

const AttachmentPdf = lazy(() => import('./AttachmentPdf'));
const rasterTypes = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const textLimit = 256 * 1024;
type PreviewKind = 'image' | 'video' | 'pdf' | 'text' | 'archive';

export function attachmentPreviewKind(contentType: string, zipEnabled: boolean): PreviewKind | undefined {
  const type = contentType.split(';', 1)[0]!.toLowerCase();
  if (rasterTypes.has(type)) return 'image';
  if (type === 'video/mp4' || type === 'video/webm') return 'video';
  if (type === 'application/pdf') return 'pdf';
  if (type === 'text/plain') return 'text';
  if (type === 'application/zip' && zipEnabled) return 'archive';
}

export function AttachmentSize({size}: {size: number}) {
  const {t, number} = useText();
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const rounded = (unit: number) => number(Math.round(size / unit * 10) / 10);
  if (size >= gib) return t('issues.attachmentGigabytes', {size: rounded(gib)});
  if (size >= mib) return t('issues.attachmentMegabytes', {size: rounded(mib)});
  if (size >= 1024) return t('issues.attachmentSize', {size: rounded(1024)});
  return t('issues.attachmentBytes', {size: number(size)});
}

const mediaLimit = 128 * 1024 * 1024;

function mountMediaFrame() {
  window.addEventListener('message', (event: MessageEvent<Blob>) => {
    if (event.source !== window.parent || !event.ports[0] || !(event.data instanceof Blob)) return;
    const channel = event.ports[0];
    const source = URL.createObjectURL(event.data);
    const media = document.querySelector<HTMLVideoElement | HTMLImageElement>('img, video')!;
    media.addEventListener('error', () => channel.postMessage('error'), {once: true});
    document.addEventListener('keydown', key => {
      if (key.key === 'Escape' && !document.fullscreenElement) channel.postMessage('close');
    });
    window.addEventListener('pagehide', () => {
      URL.revokeObjectURL(source);
      channel.close();
    }, {once: true});
    media.src = source;
  }, {once: true});
}

async function readMedia(url: string, contentType: string, size: number, signal: AbortSignal) {
  const response = await fetch(url, {credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal});
  if (response.status !== 200 || Number(response.headers.get('content-length')) !== size ||
      response.headers.get('content-type')?.split(';', 1)[0] !== contentType) {
    await response.body?.cancel();
    throw new Error('Invalid media preview response');
  }
  const blob = await response.blob();
  if (blob.size !== size) throw new Error('Incomplete media preview');
  return blob;
}

function MediaPreview({url, name, kind, size, contentType, close}: {
  url: string; name: string; kind: 'video' | 'image'; size: number; contentType: string; close: () => void;
}) {
  const {locale, t} = useText();
  const [media, setMedia] = useState<Blob>();
  const [error, setError] = useState(false);
  const previewChannel = useRef<MessagePort>(null);
  const stopFrame = useRef<() => void>(null);
  useEffect(() => {
    if (size > mediaLimit) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
    void readMedia(url, contentType, size, signal).then(setMedia, () => {
      if (!abort.signal.aborted) setError(true);
    });
    return () => {
      abort.abort();
      stopFrame.current?.();
      previewChannel.current?.close();
    };
  }, [url, contentType, size]);
  const payload = useMemo(() => ({
    locale,
    style: ':root{color-scheme:light dark}body{display:grid;place-items:center;background:Canvas;margin:0;height:100vh}' +
      'img,video{display:block;max-width:100%;max-height:100%;object-fit:contain}video{width:100%}',
    script: '(' + mountMediaFrame.toString() + ')()',
    body: kind === 'video' ? '<video controls playsinline preload="metadata" aria-label="' + escapeMarkup(name) +
      '"></video>' : '<img alt="' + escapeMarkup(name) + '">',
  }), [kind, locale, name]);
  if (error) return <Notice error="ATTACHMENT_PREVIEW_FAILED"/>;
  if (size > mediaLimit) return <p className="issue-muted">
    {t('issues.attachmentMediaLimit')}
  </p>;
  if (!media) return <Loading/>;
  return <iframe className="issue-attachment-frame issue-attachment-frame-media" sandbox="allow-scripts"
    referrerPolicy="no-referrer" title={name} src={frameUrl(kind)} onLoad={event => {
      const frame = event.currentTarget.contentWindow;
      if (!frame) return;
      previewChannel.current?.close();
      const {port1, port2} = new MessageChannel();
      previewChannel.current = port1;
      port1.onmessage = ({data}: MessageEvent<unknown>) => {
        if (data === 'error') setError(true);
        if (data === 'close') close();
      };
      stopFrame.current?.();
      stopFrame.current = openFrame(frame, payload, () => frame.postMessage(media, '*', [port2]));
    }}/>;
}

async function readText(url: string, size: number, signal: AbortSignal) {
  const length = Math.min(size, textLimit);
  const partial = length < size;
  const response = await fetch(url, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: partial ? {range: 'bytes=0-' + (length - 1)} : {},
  });
  if (response.status !== (partial ? 206 : 200) || Number(response.headers.get('content-length')) !== length ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('text/plain')) {
    await response.body?.cancel();
    throw new Error('Invalid text preview response');
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== length) throw new Error('Incomplete text preview');
  return new TextDecoder().decode(bytes, {stream: partial});
}

function TextPreview({url, name, size}: {url: string; name: string; size: number}) {
  const {locale, t} = useText();
  const [text, setText] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
    void readText(url, size, signal).then(setText, () => {
      if (!abort.signal.aborted) setError(true);
    });
    return () => abort.abort();
  }, [url, size]);
  const doc = useMemo(() => text === undefined ? undefined : frameDocument({
    locale, body: '<pre>' + escapeMarkup(text) + '</pre>',
    style: ':root{color-scheme:light dark}body{background:Canvas;color:CanvasText;margin:12px}' +
      'pre{margin:0;font:13px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}',
  }), [text, locale]);
  if (error) return <Notice error="ATTACHMENT_PREVIEW_FAILED"/>;
  if (doc === undefined) return <Loading/>;
  return <>
    <iframe className="issue-attachment-frame issue-attachment-frame-text" referrerPolicy="no-referrer"
      sandbox="" title={name} srcDoc={doc}/>
    {size > textLimit && <p className="issue-muted">{t('issues.attachmentTextTruncated')}</p>}
  </>;
}

function ArchivePreview({path}: {path: string}) {
  const {t} = useText();
  const archive = useResource<AttachmentArchive>(path + '/expand/human');
  if (archive.error) return <Notice error={archive.error}/>;
  if (!archive.data) return <Loading/>;
  const {entries, totalEntryCount} = archive.data;
  if (!entries.length) return <p className="issue-muted">{t('issues.attachmentArchiveEmpty')}</p>;
  return <div className="issue-attachment-archive">
    <p className="issue-muted">{t('issues.attachmentArchiveCount', {count: totalEntryCount})}</p>
    <ul>
      {entries.map((entry, index) => <li key={index}>
        <Icon name={entry.directory ? 'folder' : 'file'}/>
        <span><bdi dir="ltr">{entry.name}</bdi>
          {entry.unsafe && <small className="attachment-archive-unsafe muted">{t('issues.attachmentArchiveUnsafe')}</small>}
        </span>
        {!entry.directory && <small><AttachmentSize size={entry.size}/></small>}
      </li>)}
    </ul>
    {entries.length < totalEntryCount && <p className="issue-muted">
      {t('issues.attachmentArchiveTruncated', {count: entries.length})}
    </p>}
  </div>;
}

export function AttachmentPreview({attachment, path, kind, close}: {
  attachment: IssueAttachment; path: string; kind: PreviewKind; close: () => void;
}) {
  const {t} = useText();
  const {name, size} = attachment;
  const url = '/api' + path + '/preview';
  return <IssueDialog title={name} close={close} className="issue-attachment-dialog">
    <div className="issue-attachment-viewer">
      {kind === 'image' || kind === 'video' ? <MediaPreview kind={kind} url={url} name={name} contentType={attachment.contentType} size={size} close={close}/> : null}
      {kind === 'text' && <TextPreview url={url} name={name} size={size}/>}
      {kind === 'pdf' && <Suspense fallback={<Loading/>}>
        <AttachmentPdf url={url} name={name} size={size} close={close}/>
      </Suspense>}
      {kind === 'archive' && <ArchivePreview path={path}/>}
      <div className="issue-attachment-viewer-actions">
        <span className="issue-muted"><AttachmentSize size={size}/></span>
        <a href={'/api' + path} download={name} className="btn">
          <Icon name="download"/>{t('issues.attachmentDownload')}
        </a>
      </div>
    </div>
  </IssueDialog>;
}
