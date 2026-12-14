import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { link, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { siteRestoreUploadChunkBytes } from '@taskcup/shared';
import { archiveDirectoryMode, archiveFileMode } from '../../core/archive-file-permissions';

export const restoreUploadName = /^restore-upload-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
export const restoreUploadDirectory = (root:string,id:string) => join(root,'restore-upload-'+id);
export const restoreUploadChunkPath = (directory:string,offset:number) => join(directory,String(offset)+'.part');

async function readChunk(path:string,bytes:number) {
  const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size!==bytes) return null;
    return await file.readFile();
  } finally { await file.close(); }
}

export async function saveRestoreUploadChunk(directory:string,offset:number,bytes:Buffer) {
  const path = restoreUploadChunkPath(directory,offset);
  await mkdir(directory,{recursive:true,mode:archiveDirectoryMode()});
  const temporary = join(directory,'.'+randomUUID());
  const file = await open(temporary,'wx',archiveFileMode());
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    // The chunk is immutable after publication. A session timeout between the
    // filesystem write and the database commit leaves a retryable receipt.
    try { await link(temporary,path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
      const received = await readChunk(path,bytes.length);
      if (!received || !bytes.equals(received)) return false;
    }
    const parent = await open(directory,'r');
    try { await parent.sync(); }
    finally { await parent.close(); }
    return true;
  } finally { await rm(temporary,{force:true}); }
}

export async function assembleRestoreUpload(directory:string,size:number,signal:AbortSignal) {
  async function* chunks() {
    for (let offset=0;offset<size;offset+=siteRestoreUploadChunkBytes) {
      signal.throwIfAborted();
      const length = Math.min(siteRestoreUploadChunkBytes,size-offset);
      const bytes = await readChunk(restoreUploadChunkPath(directory,offset),length);
      if (!bytes) throw Error('Incomplete site restore upload');
      yield bytes;
    }
  }
  const output = join(directory,'archive');
  await pipeline(Readable.from(chunks()),createWriteStream(output,{flags:'wx',mode:0o600}),{signal});
  return output;
}
