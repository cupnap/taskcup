import type { SiteProjectArchive } from '@taskcup/shared';
import { archiveDownloadWorker, saveArchiveStream } from './project-download-browser';

export async function downloadProjectArchive(path:string,mode:SiteProjectArchive['mode'],signal:AbortSignal) {
  const url = '/api'+path+'/archive?mode='+mode+'&stream=true';
  const worker = await archiveDownloadWorker(signal);
  signal.throwIfAborted();
  if (worker) return saveArchiveStream(worker,url,signal);

  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.click();
}
