import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { AppLocale } from '@taskcup/shared';

type PdfInit = {
  renderer: string;
  worker: string;
  size: number;
  locale: AppLocale;
  pageLabel: string;
  failure: string;
};
type PdfReply = {type: 'data'; offset: number; bytes: ArrayBuffer} | {type: 'error'};

// This function is serialized into the sandbox document. Keep it self-contained
// so its closure never includes anything from the application origin.
export function mountPdfFrame(loadPdf: (url: string) => Promise<typeof import('pdfjs-dist')>) {
  window.addEventListener('message', async (event: MessageEvent<PdfInit>) => {
    if (event.source !== window.parent || !event.ports[0]) return;
    const channel = event.ports[0];
    const init = event.data;
    const status = document.querySelector('output')!;
    const canvas = document.querySelector('canvas')!;
    const pages = document.querySelector('nav')!;
    const back = document.querySelector<HTMLButtonElement>('#back')!;
    const next = document.querySelector<HTMLButtonElement>('#next')!;
    const counter = document.querySelector<HTMLSpanElement>('#counter')!;
    const rendererUrl = URL.createObjectURL(new Blob([init.renderer], {type: 'text/javascript'}));
    const workerUrl = URL.createObjectURL(new Blob([init.worker], {type: 'text/javascript'}));
    let documentTask: {destroy(): Promise<void>} | undefined;

    let failed = false;
    function fail() {
      if (failed) return;
      failed = true;
      status.textContent = init.failure;
      status.hidden = false;
      pages.hidden = true;
      canvas.hidden = true;
      void documentTask?.destroy().catch(() => undefined);
    }

    try {
      const pdf = await loadPdf(rendererUrl);
      // PDF.js falls back to its local message handler in browsers that disallow
      // blob Workers in opaque frames. The parser still runs inside this frame.
      pdf.GlobalWorkerOptions.workerSrc = workerUrl;
      class AttachmentRanges extends pdf.PDFDataRangeTransport {
        override requestDataRange(begin: number, end: number) {
          channel.postMessage({type: 'range', begin, end});
        }
      }
      const range = new AttachmentRanges(init.size, new Uint8Array(0));
      channel.onmessage = ({data}: MessageEvent<PdfReply>) => {
        if (data.type === 'error') fail();
        else range.onDataRange(data.offset, new Uint8Array(data.bytes));
      };
      const task = pdf.getDocument({
        range,
        // The iframe owns the parser, worker and canvas. It has no network access.
        disableStream: true, disableAutoFetch: true, useWasm: false, useWorkerFetch: false,
        disableFontFace: true, useSystemFonts: true,
        maxImageSize: 16_000_000, canvasMaxAreaInBytes: 64_000_000,
        enableXfa: false, verbosity: 0,
      });
      documentTask = task;
      const documentPdf = await task.promise;
      const number = new Intl.NumberFormat(init.locale);
      let current = 1;
      let drawing = false;
      async function draw(file: PDFDocumentProxy, index: number) {
        if (drawing) return;
        drawing = true;
        try {
          const page = await file.getPage(index);
          const natural = page.getViewport({scale: 1});
          const scale = Math.min(2, 1400 / Math.max(natural.width, natural.height));
          const viewport = page.getViewport({scale});
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          // Only the painted page is exposed. No PDF annotation or action is activated.
          await page.render({canvas, viewport, annotationMode: pdf.AnnotationMode.DISABLE}).promise;
          page.cleanup();
          current = index;
          canvas.hidden = false;
          status.hidden = true;
          pages.hidden = file.numPages <= 1;
          back.disabled = index === 1;
          next.disabled = index === file.numPages;
          counter.textContent = init.pageLabel.replace('{page}', number.format(index))
            .replace('{count}', number.format(file.numPages));
          if (document.activeElement === next && next.disabled) back.focus();
          if (document.activeElement === back && back.disabled) next.focus();
        } catch {
          fail();
        } finally {
          drawing = false;
        }
      }
      back.onclick = () => { if (current > 1) void draw(documentPdf, current - 1); };
      next.onclick = () => { if (current < documentPdf.numPages) void draw(documentPdf, current + 1); };
      document.addEventListener('keydown', key => {
        if (key.key === 'Escape') channel.postMessage({type: 'close'});
      });
      window.addEventListener('pagehide', () => {
        if (!failed) void task.destroy().catch(() => undefined);
        URL.revokeObjectURL(workerUrl);
        URL.revokeObjectURL(rendererUrl);
        channel.close();
      }, {once: true});
      await draw(documentPdf, current);
    } catch {
      fail();
    }
  }, {once: true});
}
