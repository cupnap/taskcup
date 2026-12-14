import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { siteBackupEncryptedMagic } from '@taskcup/shared';
import { createWriteStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { archiveFileMode } from '../../src/core/archive-file-permissions';
import type { SecretKeys } from '../../src/modules/secrets';

const magic = Buffer.from(siteBackupEncryptedMagic);
const saltBytes = 32;
const signatureBytes = 32;
const tagBytes = 16;
const frameBytes = 1024 * 1024;
const prefixBytes = magic.length + saltBytes + 1 + 4;
const maxHeaderBytes = 256 * 1024 * 1024;
const keyName = /^[A-Za-z0-9_-]{1,64}$/;

export const invalidBackup = () => Error('Invalid Taskcup backup archive');
export const backupAuthenticationFailure = () => Error('Backup authentication failed. Check the archive and the configured secret keys.');

export async function readBackupBytes(file:FileHandle,size:number,offset:number) {
  const bytes=Buffer.allocUnsafe(size);
  let read=0;
  while(read<size) {
    const {bytesRead}=await file.read(bytes,read,size-read,offset+read);
    if(!bytesRead) throw invalidBackup();
    read+=bytesRead;
  }
  return bytes;
}

function derive(master:Buffer,salt:Buffer,usage:'header'|'payload') {
  return Buffer.from(hkdfSync('sha256',master,salt,'taskcup.site-backup.v2.'+usage,32));
}

function sign(master:Buffer,salt:Buffer,prefix:Buffer,keyId:Buffer,header:Buffer) {
  return createHmac('sha256',derive(master,salt,'header')).update(prefix).update(keyId).update(header).digest();
}

function frameNonce(index:number) {
  const nonce=Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(index),4);
  return nonce;
}

export const encryptedLength = (payloadBytes:number) => payloadBytes+Math.ceil(payloadBytes/frameBytes)*tagBytes;

export async function writeBackupEnvelope(output:string,metadata:unknown,compressed:string,payloadBytes:number,keys:SecretKeys,signal?:AbortSignal) {
  const keyId=Buffer.from(keys.active,'ascii');
  const master=keys.get(keys.active);
  const salt=randomBytes(saltBytes);
  const header=Buffer.from(JSON.stringify(metadata));
  if(header.length>maxHeaderBytes) throw invalidBackup();
  const prefix=Buffer.alloc(prefixBytes);
  magic.copy(prefix);
  salt.copy(prefix,magic.length);
  prefix[magic.length+saltBytes]=keyId.length;
  prefix.writeUInt32BE(header.length,prefix.length-4);
  const signature=sign(master,salt,prefix,keyId,header);
  const key=derive(master,salt,'payload');
  const sealed=async function* () {
    yield prefix;
    yield keyId;
    yield header;
    yield signature;
    const input=await open(compressed,'r');
    try {
      for(let position=0;position<payloadBytes;position+=frameBytes) {
        signal?.throwIfAborted();
        const data=await readBackupBytes(input,Math.min(frameBytes,payloadBytes-position),position);
        const cipher=createCipheriv('aes-256-gcm',key,frameNonce(position/frameBytes));
        cipher.setAAD(signature);
        yield cipher.update(data);
        yield cipher.final();
        yield cipher.getAuthTag();
      }
    } finally {
      await input.close();
    }
  };
  await pipeline(Readable.from(sealed()),createWriteStream(output,{flags:'wx',mode:archiveFileMode()}),{signal});
}

export async function readBackupEnvelope(file:FileHandle,fileBytes:number,keys:SecretKeys,signal?:AbortSignal) {
  if(fileBytes<2) throw invalidBackup();
  const first=await readBackupBytes(file,2,0);
  if(first[0]===0x1f && first[1]===0x8b) return null;
  const prefix=await readBackupBytes(file,prefixBytes,0);
  if(!prefix.subarray(0,magic.length).equals(magic)) throw invalidBackup();
  const salt=prefix.subarray(magic.length,magic.length+saltBytes);
  const keyLength=prefix[magic.length+saltBytes]!;
  const headerLength=prefix.readUInt32BE(prefix.length-4);
  const offset=prefixBytes+keyLength+headerLength+signatureBytes;
  if(!keyLength || keyLength>64 || !headerLength || headerLength>maxHeaderBytes || offset>=fileBytes) throw invalidBackup();
  const keyId=await readBackupBytes(file,keyLength,prefixBytes);
  const version=keyId.toString('latin1');
  if(!keyName.test(version) || !keys.versions.includes(version)) throw backupAuthenticationFailure();
  const signature=await readBackupBytes(file,signatureBytes,offset-signatureBytes);
  const master=keys.get(version);
  const headerOffset=prefixBytes+keyLength;
  const mac=createHmac('sha256',derive(master,salt,'header')).update(prefix).update(keyId);
  for(let position=0;position<headerLength;position+=frameBytes) {
    signal?.throwIfAborted();
    mac.update(await readBackupBytes(file,Math.min(frameBytes,headerLength-position),headerOffset+position));
  }
  if(!timingSafeEqual(mac.digest(),signature)) throw backupAuthenticationFailure();
  const header=await readBackupBytes(file,headerLength,headerOffset);
  if(!timingSafeEqual(sign(master,salt,prefix,keyId,header),signature)) throw backupAuthenticationFailure();
  let metadata:unknown;
  try { metadata=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(header)); }
  catch { throw invalidBackup(); }
  const key=derive(master,salt,'payload');
  async function* decrypt(payloadBytes:number) {
    let position=offset;
    for(let remaining=payloadBytes,index=0;remaining>0;index++) {
      signal?.throwIfAborted();
      const size=Math.min(frameBytes,remaining);
      const bytes=await readBackupBytes(file,size+tagBytes,position);
      const decipher=createDecipheriv('aes-256-gcm',key,frameNonce(index),{authTagLength:tagBytes});
      decipher.setAAD(signature);
      decipher.setAuthTag(bytes.subarray(size));
      let plain:Buffer;
      try { plain=Buffer.concat([decipher.update(bytes.subarray(0,size)),decipher.final()]); }
      catch { throw backupAuthenticationFailure(); }
      yield plain;
      position+=size+tagBytes;
      remaining-=size;
    }
  }
  return {metadata,offset,decrypt};
}
