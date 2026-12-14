import {errorSchema, exportMedia, type ExportFormat} from '@taskcup/shared';
import {RequestError} from '../../client';

export type DownloadFormat = ExportFormat | 'png';
const mediaFor = {
  ...exportMedia,
  png: {type: 'image/png', extension: 'png'},
} as const;

function isPrintExport(format: DownloadFormat) {
  return format === 'print-list' || format === 'print-details';
}

async function readExport(url: string, format: DownloadFormat | undefined) {
  let response: Response;
  try {
    response = await fetch(url, {credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
  } catch {
    throw new RequestError('NETWORK', 0);
  }
  if (!response.ok) {
    const data = errorSchema.safeParse(await response.json().catch(() => undefined));
    if (response.status === 401 && data.success && data.data.error.code === 'UNAUTHENTICATED')
      window.dispatchEvent(new Event('taskcup:session-ended'));
    throw new RequestError(data.success ? data.data.error.code : 'UNKNOWN', response.status,
      data.success ? data.data.error.details : undefined);
  }
  const type = response.headers.get('content-type')?.split(';', 1)[0];
  const media = format ? mediaFor[format] : Object.values(exportMedia).find(value => value.type === type);
  if (!media || media.type !== type) {
    await response.body?.cancel();
    throw new RequestError('UNKNOWN', response.status);
  }
  return {response, media};
}

export function deliverExport(url: string, format: DownloadFormat, {attachment = false} = {}) {
  return deliver(url, format, !attachment && isPrintExport(format));
}

export function deliverQueuedExport(url: string) {
  return deliver(url, undefined, false);
}

async function deliver(url: string, format: DownloadFormat | undefined, print: boolean) {
  const preview = print ? window.open('about:blank', '_blank') : null;
  if (print && !preview) throw new RequestError('EXPORT_POPUP_BLOCKED', 0);
  if (preview) preview.opener = null;
  try {
    const {response, media} = await readExport(url, format);
    const data = await response.blob();
    if (preview?.closed) return;
    const fileUrl = URL.createObjectURL(data);
    try {
      if (preview) preview.location.replace(fileUrl);
      else {
        const disposition = response.headers.get('content-disposition') ?? '';
        const filename = /filename="([\da-z][\da-z_-]*\.[\da-z]+)"/iu.exec(disposition)?.[1];
        const link = document.createElement('a');
        link.href = fileUrl;
        link.download = filename ?? 'issues.' + media.extension;
        link.click();
      }
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(fileUrl), 60_000);
    }
  } catch (error) {
    preview?.close();
    throw error;
  }
}
