import {
  requestLimits, siteProjectStreamEndSchema, siteProjectStreamErrorSchema, siteProjectStreamHeaderSchema, siteProjectStreamRecordSchema,
  siteProjectUploadBatchSchema, siteProjectUploadInputSchema, siteProjectUploadSchema,
  type SiteProjectStreamRecord,
} from '@taskcup/shared';
import { RequestError, send } from '../../client';
import { projectArchiveTrailer } from './project-archive-trailer';

type Upload = ReturnType<typeof siteProjectUploadSchema.parse>;
const maxBatchRecords = 200;
const maxBatchBytes = requestLimits.jsonBytes-64;
const encoder = new TextEncoder();
const invalidArchive = () => new RequestError('SITE_EXPORT_INVALID_ARCHIVE',400);
const oversized = () => new RequestError('SITE_PROJECT_ARCHIVE_TOO_LARGE',413);

async function* archiveLines(file:Blob) {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let pending = '';
  function decode(bytes?:Uint8Array) {
    try { return decoder.decode(bytes,{stream:bytes!==undefined}); }
    catch { throw invalidArchive(); }
  }
  try {
    for (;;) {
      const chunk = await reader.read().catch(()=>{throw invalidArchive();});
      if (chunk.done) break;
      const lines = (pending+decode(chunk.value)).split('\n');
      pending = lines.pop()!;
      if (pending.length>maxBatchBytes) throw oversized();
      yield* lines;
    }
    pending += decode();
    if (pending) yield pending;
  } finally {
    await reader.cancel().catch(()=>undefined);
    reader.releaseLock();
  }
}

function readLine(line:string) {
  if (line.length>maxBatchBytes) throw oversized();
  try { return JSON.parse(line) as unknown; }
  catch { throw invalidArchive(); }
}

export async function uploadProjectArchive(path:string,file:Blob,revision:string,prior:Upload|undefined,
  checkpoint:(upload:Upload)=>void) {
  const lines = archiveLines(file);
  try {
    const first = await lines.next();
    if (first.done) throw invalidArchive();
    const header = siteProjectStreamHeaderSchema.safeParse(readLine(first.value));
    if (!header.success) throw invalidArchive();
    const trailer = await projectArchiveTrailer(file).catch(()=>{throw invalidArchive();});
    const failure = siteProjectStreamErrorSchema.safeParse(trailer);
    if (failure.success) throw new RequestError(failure.data.error.code,409);
    let upload = prior ?? siteProjectUploadSchema.parse(await send(path+'/uploads','POST',siteProjectUploadInputSchema,{
      revision,header:header.data,
    }));
    const uploadPath = path+'/uploads/'+upload.id;
    checkpoint(upload);
    let count = 0;
    let bytes = 0;
    let batch:SiteProjectStreamRecord[] = [];
    async function flush() {
      if (!batch.length) return;
      const next = siteProjectUploadSchema.parse(await send(uploadPath,'PUT',siteProjectUploadBatchSchema,{offset:upload.records,records:batch}));
      if (next.id!==upload.id || next.records!==upload.records+batch.length) throw invalidArchive();
      upload = next;
      checkpoint(upload);
      batch = [];
      bytes = 0;
    }
    for await (const line of lines) {
      const value = readLine(line);
      const end = siteProjectStreamEndSchema.safeParse(value);
      if (end.success) {
        if (end.data.records!==count || !(await lines.next()).done) throw invalidArchive();
        await flush();
        if (upload.records!==count) throw invalidArchive();
        return {header:header.data,uploadPath,end:end.data};
      }
      const record = siteProjectStreamRecordSchema.safeParse(value);
      if (!record.success) throw invalidArchive();
      count++;
      if (count<=upload.records) continue;
      const size = encoder.encode(JSON.stringify(record.data)).byteLength+1;
      if (size>maxBatchBytes) throw oversized();
      if (batch.length===maxBatchRecords || bytes+size>maxBatchBytes) await flush();
      batch.push(record.data);
      bytes += size;
    }
    throw invalidArchive();
  } finally {
    await lines.return(undefined);
  }
}
