import type {ImportJobOptions} from '@taskcup/shared';
import {createHash} from 'node:crypto';
import type {JobRow} from './jobs';

type SourceJob = Pick<JobRow,'digest'|'remote'|'source_namespace'>;

export function fileImportNamespace(format:ImportJobOptions['format'],source:string) {
  return createHash('sha256').update(JSON.stringify([format,source])).digest('hex');
}

export function importFilePrefix(job:SourceJob) {
  return (job.remote ? 'remote:' : 'file:')+job.digest+':';
}

export function importSourcePrefix(job:SourceJob) {
  return job.source_namespace ? 'export:'+job.source_namespace+':' : importFilePrefix(job);
}

export function privateFilePrefix(job:SourceJob,actorId:string) {
  return 'visible:'+actorId+':'+importFilePrefix(job);
}

export function importSourceIdentity(job:SourceJob,row:number,sourceId?:string) {
  const suffix = sourceId === undefined ? String(row) : 'id:'+sourceId;
  const file = importFilePrefix(job)+suffix;
  const source = job.source_namespace && sourceId !== undefined ? importSourcePrefix(job)+'id:'+sourceId : file;
  return {file,source,suffix};
}

// The prefix, SHA-256 digest and ":id:" occupy 73 characters in a file-source key.
// Keep this expression aligned with the partial index.
export const fileSourceReference = 'substring(s.source FROM 74)';
export const isFileSource = "s.source LIKE 'file:%:id:%' AND s.issue_id IS NOT NULL";
