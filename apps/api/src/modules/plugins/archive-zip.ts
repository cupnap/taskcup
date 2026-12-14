import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { pluginArchiveHardLimit } from '@taskcup/shared';
import { ApiError } from '../../core';

const entryLimit=256;
const fileLimit=2*1024*1024;
const totalLimit=16*1024*1024;
const invalid=()=>new ApiError(400,'PLUGIN_ARCHIVE_INVALID','Invalid ZIP entry, filename or file type');
const oversized=()=>new ApiError(413,'PLUGIN_ARCHIVE_LIMIT','Plugin archive exceeds its file count or size limit');
export const assetPathPattern=/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const media=new Map([
  ['html','text/html'],['js','text/javascript'],['css','text/css'],
  ['png','image/png'],['jpg','image/jpeg'],['jpeg','image/jpeg'],['gif','image/gif'],['webp','image/webp'],['ico','image/x-icon'],
]);
const noticeFiles=new Set(['LICENSE.txt','LICENSE-MIT.txt','THIRD-PARTY-NOTICES.txt']);
type Asset={path:string; type:string; bytes:Buffer};
function validContent(bytes:Buffer,type:string) {
  if (type.startsWith('text/') || type==='application/json') {
    // ZIP metadata alone cannot distinguish a renamed binary from source text.
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    return !/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text);
  }
  switch (type) {
    case 'image/png': return bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
    case 'image/jpeg': return bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
    case 'image/gif': return ['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6));
    case 'image/webp': return bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP';
    case 'image/x-icon': return bytes.subarray(0,4).equals(Buffer.from([0,0,1,0]));
    default: return false;
  }
}

async function extract(zip:ZipFile,entry:Entry) {
  const stream=await new Promise<Readable>((resolve,reject)=>
    zip.openReadStream(entry,(err,handle)=>err?reject(err):resolve(handle)));
  let length=0;
  const chunks:Buffer[]=[];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    length+=chunk.length;
    if (length>fileLimit || length>entry.uncompressedSize) throw oversized();
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks,length);
  if (length!==entry.uncompressedSize || crc32(bytes)!==entry.crc32) throw invalid();
  return bytes;
}

export async function inspectArchive(upload:Buffer) {
  if (upload.length>pluginArchiveHardLimit) throw oversized();
  let zip:ZipFile|undefined;
  try {
    zip=await new Promise<ZipFile>((resolve,reject)=>fromBuffer(upload,{
      lazyEntries:true,strictFileNames:true,validateEntrySizes:true,
    },(err,value)=>err?reject(err):resolve(value)));
    if (zip.entryCount>entryLimit) throw oversized();
    let total=0;
    const paths=new Set<string>();
    const assets:Asset[]=[];
    for (let i=0;i<zip.entryCount;i++) {
      const next=once(zip,'entry');
      zip.readEntry();
      const [entry]=await next as [Entry];
      const directory=entry.fileName.endsWith('/');
      const path=directory?entry.fileName.slice(0,-1):entry.fileName;
      const mode=entry.externalFileAttributes>>>16;
      const kind=mode&0o170000;
      if (path.length>511 || !assetPathPattern.test(path) || paths.has(path) || (!directory && (mode&0o111)!==0) ||
          (kind!==0 && kind!==(directory?0o040000:0o100000)) || entry.isEncrypted() ||
          ![0,8].includes(entry.compressionMethod)) throw invalid();
      paths.add(path);
      const offset=entry.relativeOffsetOfLocalHeader;
      if (upload.readUInt32LE(offset)!==0x04034b50 || upload.readUInt16LE(offset+8)!==entry.compressionMethod ||
        !upload.subarray(offset+30,offset+30+upload.readUInt16LE(offset+26)).equals(Buffer.from(entry.fileName)))
        throw invalid();
      total+=entry.uncompressedSize;
      if (entry.uncompressedSize>fileLimit || total>totalLimit) throw oversized();
      if (directory) {
        if (entry.uncompressedSize) throw invalid();
        continue;
      }
      const type=path==='manifest.json' || noticeFiles.has(path)?'text/plain':media.get(path.split('.').pop()?.toLowerCase()??'');
      if (!type) throw invalid();
      const bytes=await extract(zip,entry);
      if (!validContent(bytes,type)) throw invalid();
      assets.push({path,type,bytes});
    }
    if (!assets.length) throw invalid();
    return assets;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalid();
  } finally {
    zip?.close();
  }
}
