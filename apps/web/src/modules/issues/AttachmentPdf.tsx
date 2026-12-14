import { useEffect, useMemo, useRef, useState } from 'react';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { escapeMarkup, frameUrl, openFrame } from './attachment-frame';
import { mountPdfFrame } from './attachment-pdf-frame';

const source = () => import('./attachment-pdf-sources');
const sliceSize = 1024 * 1024;
const maxRange = 4 * sliceSize;
const frameCss = `
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; color: CanvasText; }
  body { margin: 0; background: Canvas; text-align: center; }
  nav { position: sticky; top: 0; display: flex; justify-content: center; align-items: center; gap: 12px;
    padding: 7px; background: Canvas; border-bottom: 1px solid GrayText; }
  [hidden] { display: none; }
  button { min-height: 32px; color: ButtonText; background: ButtonFace; border: 1px solid GrayText;
    border-radius: 5px; padding: 3px 8px; font: inherit; }
  button:disabled { color: GrayText; }
  button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  #counter { font-variant-numeric: tabular-nums; white-space: nowrap; }
  output { display: block; padding: 14px; }
  canvas { display: block; max-width: calc(100% - 16px); height: auto; margin: 8px auto; }
  @media (max-width: 380px) { nav { gap: 5px; } button { font-size: 12px; padding-inline: 5px; } }
`;

async function readRange(url: string, begin: number, end: number, signal: AbortSignal) {
  const target = new Uint8Array(end - begin);
  for (let start = begin; start < end; start += sliceSize) {
    const last = Math.min(start + sliceSize, end) - 1;
    const response = await fetch(url, {
      credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      headers: {range: 'bytes=' + start + '-' + last},
    });
    // Accept only the requested range. Never buffer a whole response as a fallback.
    if (response.status !== 206 || !response.headers.get('content-range')?.startsWith('bytes ' + start + '-' + last + '/')
      || Number(response.headers.get('content-length')) !== last - start + 1) {
      await response.body?.cancel();
      throw new Error('Invalid PDF byte range');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== last - start + 1) throw new Error('Incomplete PDF byte range');
    target.set(bytes, start - begin);
  }
  return target.buffer;
}

type PdfMessage = {type: 'close'} | {type: 'range'; begin: number; end: number};

export default function AttachmentPdf({url, name, size, close}: {url: string; name: string; size: number; close: () => void}) {
  const {locale, t} = useText();
  const [assets, setAssets] = useState<Awaited<ReturnType<typeof source>>>();
  const [failed, setFailed] = useState(false);
  const connection = useRef<{channel: MessagePort; abort: AbortController}>(null);
  const stopFrame = useRef<() => void>(null);
  useEffect(() => {
    let active = true;
    void source().then(value => { if (active) setAssets(value); }, () => { if (active) setFailed(true); });
    return () => {
      active = false;
      stopFrame.current?.();
      connection.current?.abort.abort();
      connection.current?.channel.close();
    };
  }, []);
  const previous = t('issues.attachmentPdfPrevious');
  const next = t('issues.attachmentPdfNext');
  const loading = t('workspace.loading');
  const payload = useMemo(() => ({
    locale, style: frameCss,
    // Keep the sandbox's import expression outside Vite's module transform.
    script: '(' + mountPdfFrame.toString() + ')(url => import(url))',
    body: '<nav hidden aria-label="PDF"><button type="button" id="back">' + escapeMarkup(previous) +
      '</button><span aria-live="polite" id="counter"></span><button type="button" id="next">' + escapeMarkup(next) +
      '</button></nav><output aria-live="polite">' + escapeMarkup(loading) + '</output><canvas hidden aria-label="PDF"></canvas>',
  }), [locale, previous, next, loading]);

  if (failed) return <Notice error="ATTACHMENT_PREVIEW_FAILED"/>;
  if (!assets) return <Loading/>;
  return <iframe
    className="issue-attachment-frame issue-attachment-frame-document" title={name}
    sandbox="allow-scripts" referrerPolicy="no-referrer" src={frameUrl('pdf')}
    onLoad={(event) => {
      const frame = event.currentTarget.contentWindow;
      if (!frame) return;
      connection.current?.abort.abort();
      connection.current?.channel.close();
      const {port1, port2} = new MessageChannel();
      const abort = new AbortController();
      connection.current = {channel: port1, abort};
      let pending = 0;
      port1.onmessage = ({data}: MessageEvent<PdfMessage>) => {
        if (data.type === 'close') return close();
        if (data.type !== 'range') return;
        const {begin, end} = data;
        if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end > size ||
            begin >= end || end - begin > maxRange || pending >= 8) {
          port1.postMessage({type: 'error'});
          return;
        }
        pending++;
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
        void readRange(url, begin, end, signal).then(bytes => {
          port1.postMessage({type: 'data', offset: begin, bytes}, [bytes]);
        }, () => { if (!abort.signal.aborted) port1.postMessage({type: 'error'}); }).finally(() => { pending--; });
      };
      stopFrame.current?.();
      stopFrame.current = openFrame(frame, payload, () => frame.postMessage({...assets, size, locale,
        pageLabel: t('issues.attachmentPdfPage', {page: '{page}', count: '{count}'}),
        failure: t('issues.attachmentPreviewFailed')}, '*', [port2]));
    }}
  />;
}
