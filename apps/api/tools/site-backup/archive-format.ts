import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rm, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { extract, pack } from 'tar-stream';
import { z } from 'zod';
import type { SecretKeys } from '../../src/modules/secrets';
import { backupAuthenticationFailure as authentication, encryptedLength, invalidBackup as invalid, readBackupEnvelope, writeBackupEnvelope } from './archive-envelope';

export type BackupFormat = 'native'|'xml';
export const dumpEntry = 'database.dump';
const defaultMaxBytes = 20 * 1024 ** 3;
const largestMaxBytes = 1024 ** 4;
const defaultRatio = 256;
const maxFiles = 2000000;
const legacyManifestEntry = 'manifest.json';
const xmlStart = '<taskcup-backup version="1">';
const xmlEnd = '</taskcup-backup>';
const chunkBytes = 48 * 1024;
const attachmentName = /^attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\.thumbnail)?(?:\.sealed)?$/;
const validName = (name:string) => name===dumpEntry || attachmentName.test(name);
const formats = z.enum(['native','xml']);
const sizeSchema = z.number().int().min(0).max(largestMaxBytes*3);
const fileSchema = z.tuple([z.string().refine(validName),sizeSchema]);
const headerSchema = z.object({
  version:z.literal(2),format:formats,compressedBytes:sizeSchema.positive(),decodedBytes:sizeSchema.positive(),
  files:z.array(fileSchema).min(1).max(maxFiles),
}).strict();
const legacySchema = z.object({
  version:z.literal(1),format:formats,keyId:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  files:z.number().int().positive(),signature:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
type FileEntry = z.infer<typeof fileSchema>;

function limitSetting(name:string,fallback:number,minimum:number,maximum:number) {
  const value=Number(process.env[name]);
  return Number.isSafeInteger(value) && value>=minimum && value<=maximum ? value : fallback;
}

const maximumBytes = () => limitSetting('SITE_BACKUP_MAX_BYTES',defaultMaxBytes,1,largestMaxBytes);
const maximumRatio = () => limitSetting('SITE_BACKUP_MAX_COMPRESSION_RATIO',defaultRatio,2,4096);
const maxContainerBytes = (fileBytes:number,files:number) => 2*fileBytes + 1024*(files+2);

function limitBytes(limit:number,exact=false) {
  let total=0;
  return new Transform({
    transform(chunk:Buffer,_encoding,done) {
      total+=chunk.length;
      if(total>limit) done(invalid());
      else done(null,chunk);
    },
    flush(done) { done(exact && total!==limit ? invalid() : undefined); },
  });
}

function totalFileBytes(files:readonly FileEntry[],maximum:number) {
  if(files.length>maxFiles || files[0]?.[0]!==dumpEntry) throw invalid();
  const used=new Set<string>();
  let total=0;
  for(const [name,size] of files) {
    if(!validName(name) || used.has(name) || !Number.isSafeInteger(size) || size<0 || (total+=size)>maximum) throw invalid();
    used.add(name);
  }
  return total;
}

async function writeCompressed(format:BackupFormat,root:string,files:readonly FileEntry[],output:string,level:number,signal?:AbortSignal) {
  let decodedBytes=0;
  const count=new Transform({
    transform(chunk:Buffer,_encoding,done) {
      decodedBytes+=chunk.length;
      done(null,chunk);
    },
  });
  const file=createWriteStream(output,{flags:'w',mode:0o600});
  const gzip=createGzip({level});
  if(format==='xml') {
    const xml=async function* () {
      yield '<?xml version="1.0" encoding="UTF-8"?>\n'+xmlStart+'\n';
      for(const [name,size] of files) {
        yield '<file name="'+name+'" size="'+size+'">\n';
        const source=createReadStream(join(root,name),{highWaterMark:chunkBytes});
        for await (const bytes of checkedChunks(source,size)) yield '<data>'+bytes.toString('base64')+'</data>\n';
        yield '</file>\n';
      }
      yield xmlEnd+'\n';
    };
    await pipeline(Readable.from(xml()),count,gzip,file,{signal});
  } else {
    const tar=pack();
    const writing=pipeline(Readable.from(tar),count,gzip,file,{signal});
    void writing.catch(()=>tar.destroy());
    try {
      for(const [name,size] of files) {
        const entry=tar.entry({name,size,mode:0o600,type:'file'});
        await pipeline(createReadStream(join(root,name)),entry as unknown as NodeJS.WritableStream,{signal});
      }
      tar.finalize();
      await writing;
    } finally {
      tar.destroy();
      await writing.catch(()=>undefined);
    }
  }
  return {decodedBytes,compressedBytes:(await stat(output)).size};
}

export async function packBackup(format:BackupFormat,root:string,names:readonly string[],output:string,keys:SecretKeys,signal?:AbortSignal) {
  if(names.length>maxFiles || names[0]!==dumpEntry) throw invalid();
  const files:FileEntry[]=[];
  for(const name of names) {
    signal?.throwIfAborted();
    if(!validName(name)) throw invalid();
    const file=await lstat(join(root,name));
    if(!file.isFile()) throw invalid();
    files.push([name,file.size]);
  }
  totalFileBytes(files,maximumBytes());
  const spool=join(root,'.compressed-'+randomUUID());
  try {
    let sizes=await writeCompressed(format,root,files,spool,1,signal);
    // Keep very compressible legitimate copies restorable within the same safety bounds.
    if(sizes.decodedBytes>sizes.compressedBytes*maximumRatio())
      sizes=await writeCompressed(format,root,files,spool,0,signal);
    await writeBackupEnvelope(output,{version:2,format,files,...sizes},spool,sizes.compressedBytes,keys,signal);
  } finally {
    await rm(spool,{force:true});
  }
}

async function* xmlLines(source:AsyncIterable<Buffer>) {
  let pending='';
  for await(const bytes of source) {
    const text=bytes.toString('ascii');
    // XML is ASCII by construction. Reject aliases produced by ASCII decoding.
    if(!Buffer.from(text,'ascii').equals(bytes)) throw invalid();
    const lines=(pending+text).split('\n');
    pending=lines.pop()!;
    if(pending.length>chunkBytes*2) throw invalid();
    for(const line of lines) {
      if(line.length>chunkBytes*2) throw invalid();
      yield line;
    }
  }
  if(pending) throw invalid();
}

type OpenEntry = (name:string,size:number,source:AsyncIterable<Buffer>)=>Promise<void>;

async function readXml(input:AsyncIterable<Buffer>,entry:OpenEntry) {
  const lines=xmlLines(input)[Symbol.asyncIterator]();
  try {
    if((await lines.next()).value!=='<?xml version="1.0" encoding="UTF-8"?>' || (await lines.next()).value!==xmlStart)
      throw invalid();
    for(;;) {
      const {value,done}=await lines.next();
      if(done) throw invalid();
      if(value===xmlEnd) {
        if(!(await lines.next()).done) throw invalid();
        return;
      }
      const start=/^<file name="([^"]{1,100})" size="(0|[1-9]\d{0,12})">$/.exec(value);
      if(!start) throw invalid();
      const body=async function* () {
        for(;;) {
          const {value,done}=await lines.next();
          if(done) throw invalid();
          if(value==='</file>') return;
          const chunk=/^<data>([A-Za-z0-9+/]+={0,2})<\/data>$/.exec(value)?.[1];
          if(!chunk) throw invalid();
          const bytes=Buffer.from(chunk,'base64');
          if(bytes.length>chunkBytes || bytes.toString('base64')!==chunk) throw invalid();
          yield bytes;
        }
      };
      await entry(start[1]!,Number(start[2]),body());
    }
  } finally {
    await lines.return?.(undefined);
  }
}

async function readTar(input:AsyncIterable<Buffer>,entry:OpenEntry) {
  const tar=extract();
  const feeding=pipeline(Readable.from(input),tar as unknown as NodeJS.WritableStream);
  void feeding.catch(()=>undefined);
  try {
    for await(const part of tar) {
      const {name,size,type,pax,linkname}=part.header;
      if(type!=='file' || pax || linkname) throw invalid();
      await entry(name,size,part as unknown as AsyncIterable<Buffer>);
    }
    await feeding;
  } finally {
    tar.destroy();
    await feeding.catch(()=>undefined);
  }
}

async function readContainer(format:BackupFormat,input:Readable,entry:OpenEntry) {
  await (format==='xml' ? readXml : readTar)(input as AsyncIterable<Buffer>,entry);
}

async function* checkedChunks(source:AsyncIterable<Buffer>,expected:number) {
  let size=0;
  for await (const bytes of source) {
    size+=bytes.length;
    if(size>expected) throw invalid();
    yield bytes;
  }
  if(size!==expected) throw invalid();
}

async function extractEnvelope(fileBytes:number,envelope:NonNullable<Awaited<ReturnType<typeof readBackupEnvelope>>>,
  root:string,signal?:AbortSignal) {
  const parsed=headerSchema.safeParse(envelope.metadata);
  if(!parsed.success) throw invalid();
  const {format,files,decodedBytes,compressedBytes}=parsed.data;
  const total=totalFileBytes(files,maximumBytes());
  if(fileBytes!==envelope.offset+encryptedLength(compressedBytes) || decodedBytes>compressedBytes*maximumRatio() ||
    decodedBytes>maxContainerBytes(total,files.length)) throw invalid();

  const input=limitBytes(decodedBytes,true);
  const reading=pipeline(Readable.from(envelope.decrypt(compressedBytes)),createGunzip(),input,{signal});
  void reading.catch(()=>undefined);
  let position=0;
  try {
    await mkdir(join(root,'attachments'),{recursive:true,mode:0o700});
    await readContainer(format,input,async(name,size,source)=>{
      const expected=files[position++];
      if(name!==expected?.[0] || size!==expected[1]) throw invalid();
      await pipeline(Readable.from(checkedChunks(source,size)),createWriteStream(join(root,name),{flags:'wx',mode:0o600}),{signal});
    });
    await reading;
    if(position!==files.length) throw invalid();
    return format;
  } finally {
    input.destroy();
    await reading.catch(()=>undefined);
  }
}

async function legacyPass(file:FileHandle,fileBytes:number,keys:SecretKeys,root?:string,signal?:AbortSignal) {
  const maximum=maximumBytes();
  const input=limitBytes(Math.min(maxContainerBytes(maximum,maxFiles),fileBytes*maximumRatio()));
  const reading=pipeline(file.createReadStream({start:0,end:fileBytes-1,autoClose:false}),createGunzip(),input,{signal});
  void reading.catch(()=>undefined);
  const chunks=input[Symbol.asyncIterator]();
  const aggregate=createHash('sha256');
  const names=new Set<string>();
  let total=0;
  let manifest:Buffer|undefined;
  const entry:OpenEntry=async(name,size,source)=>{
    if(manifest || !Number.isSafeInteger(size) || size<0 || (names.size===0 && name!==dumpEntry) || names.has(name)) throw invalid();
    const data=checkedChunks(source,size);
    if(name===legacyManifestEntry) {
      if(size>1024) throw invalid();
      const parts:Buffer[]=[];
      for await(const bytes of data) parts.push(bytes);
      manifest=Buffer.concat(parts);
      return;
    }
    if(!validName(name) || names.size>=maxFiles || (total+=size)>maximum) throw invalid();
    const hash=createHash('sha256');
    if(root) {
      const digest=async function* () {
        for await (const bytes of data) {
          hash.update(bytes);
          yield bytes;
        }
      };
      await pipeline(Readable.from(digest()),createWriteStream(join(root,name),{flags:'wx',mode:0o600}),{signal});
    } else {
      for await (const bytes of data) hash.update(bytes);
    }
    aggregate.update(JSON.stringify([name,size,hash.digest('hex')])+'\n');
    names.add(name);
  };
  try {
    const first=await chunks.next();
    if(first.done) throw invalid();
    const head=first.value as Buffer;
    const format:BackupFormat=head[0]===60?'xml':'native';
    const source=async function* () {
      yield head;
      for(;;) {
        const chunk=await chunks.next();
        if(chunk.done) return;
        yield chunk.value as Buffer;
      }
    };
    await (format==='xml' ? readXml : readTar)(source(),entry);
    await reading;
    if(!manifest) throw invalid();
    let data:unknown;
    try { data=JSON.parse(manifest.toString('utf8')); }
    catch { throw invalid(); }
    const parsed=legacySchema.safeParse(data);
    if(!parsed.success) throw invalid();
    const {format:recorded,files,keyId,signature}=parsed.data;
    if(recorded!==format || files!==names.size || !keys.versions.includes(keyId)) throw authentication();
    // Only verification of old backups uses the legacy signer. New headers use HKDF.
    const signed=createHmac('sha256',keys.get(keyId))
      .update(JSON.stringify(['taskcup.site-backup.v1',format,keyId,files])).update(aggregate.digest()).digest();
    if(!timingSafeEqual(Buffer.from(signature,'hex'),signed)) throw authentication();
    return format;
  } finally {
    input.destroy();
    await reading.catch(()=>undefined);
  }
}

export async function unpackBackup(archive:string,root:string,keys:SecretKeys,signal?:AbortSignal):Promise<BackupFormat> {
  const file=await open(archive,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const initial=await file.stat();
    if(!initial.isFile()) throw invalid();
    const envelope=await readBackupEnvelope(file,initial.size,keys,signal);
    if(envelope) return await extractEnvelope(initial.size,envelope,root,signal);
    if(initial.size>maxContainerBytes(maximumBytes(),maxFiles)) throw invalid();
    // The legacy footer can only be authenticated after inflation. Scan the
    // entire archive with bounded reads before opening any output file.
    await legacyPass(file,initial.size,keys,undefined,signal);
    const current=await file.stat();
    if(initial.size!==current.size || initial.ctimeMs!==current.ctimeMs || initial.mtimeMs!==current.mtimeMs) throw invalid();
    await mkdir(join(root,'attachments'),{recursive:true,mode:0o700});
    return await legacyPass(file,current.size,keys,root,signal);
  } finally {
    await file.close();
  }
}

export async function syncPath(path:string) {
  const file=await open(path,'r');
  try { await file.sync(); }
  finally { await file.close(); }
}
