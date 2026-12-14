import {idSchema, type IssueExportJob} from '@taskcup/shared';

export const exportsPage = '/exports';
export const jobsEndpoint = '/export/jobs';
export const jobEndpoint = (id: string) => jobsEndpoint + '/' + encodeURIComponent(id);

export function activeExport(job: IssueExportJob) {
  return job.state === 'queued' || job.state === 'running';
}

export function safeExportDownloadPath(url: string | null | undefined) {
  const id = idSchema.safeParse(/^\/api\/export\/jobs\/([^/]+)\/file$/u.exec(url ?? '')?.[1]);
  return id.success ? '/api' + jobEndpoint(id.data) + '/file' : null;
}
