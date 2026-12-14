import { constants, createWriteStream } from 'node:fs';
import { open, opendir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Pool } from 'pg';
import { siteOutbound } from '../../src/core/outbound';
import {
  S3Object, attachmentKeyVersion, fileByteSource, streamAttachment, unsealAttachment,
  type S3Credentials, type S3Store,
} from '../../src/modules/issues';
import { SecretStore, type SecretKeys } from '../../src/modules/secrets';
import { syncPath } from './archive-format';

type Remote = S3Store & {size:number;object:string};
type AttachmentRow = {
  id:string; blob:string; sealed:boolean; size:number; key_id:string|null; thumbnail_key_id:string|null;
  endpoint:string|null; store_id:string|null; bucket:string|null; prefix:string|null; region:string|null;
  object_size:number|null; object_key:string|null;
};
type Asset = {id:string;name:string;sealed:boolean;size?:number;keyId:string|null;remote?:Remote};
const missing = (error:unknown) => (error as NodeJS.ErrnoException)?.code==='ENOENT';

async function* assets(db:Pool) {
  let last='00000000-0000-0000-0000-000000000000';
  const seen=new Set<string>();
  for (;;) {
    const {rows}=await db.query<AttachmentRow>(
      `SELECT a.id, coalesce(a.blob_id,a.id) AS blob,a.sealed,a.size,a.key_id,a.thumbnail_key_id,
        s.id AS store_id,s.endpoint,s.bucket,s.prefix,s.region,o.byte_count::float8 AS object_size,
        o.object_key FROM (
          SELECT id,blob_id,sealed,size,key_id,thumbnail_key_id FROM issue_attachments WHERE id>$1 ORDER BY id LIMIT 1000
        ) a LEFT JOIN issue_attachment_s3_objects o
          ON o.attachment_id=coalesce(a.blob_id,a.id) AND o.state IN ('copied','ready','delete')
        LEFT JOIN issue_attachment_s3_stores s ON s.id=o.store_id
        ORDER BY a.id`, [last],
    );
    for (const row of rows) {
      const name=row.blob+(row.sealed ? '.sealed' : '');
      if (!seen.has(name)) {
        seen.add(name);
        const remote=row.store_id && row.object_size ? {
          id:row.store_id,size:row.object_size,object:row.object_key ?? row.blob,
          endpoint:row.endpoint!,region:row.region!,bucket:row.bucket!,prefix:row.prefix!,
        }:undefined;
        yield {id:row.blob,name,sealed:row.sealed,size:row.size,keyId:row.key_id,remote} satisfies Asset;
      }
      if(row.thumbnail_key_id) {
        const id=row.id+'.thumbnail';
        yield {id,name:id+'.sealed',sealed:true,keyId:row.thumbnail_key_id} satisfies Asset;
      }
    }
    if(rows.length<1000) return;
    last=rows.at(-1)!.id;
  }
}

async function openLocal(directory:string,asset:Asset) {
  const file=await open(join(directory,asset.name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const metadata=await file.stat();
    if(!metadata.isFile()) throw Error('Invalid attachment in backup');
    return fileByteSource(file,metadata.size);
  } catch(error) {
    await file.close();
    throw error;
  }
}

async function remoteFile(outbound:Pool,snapshot:Pool,store:SecretStore,remote:Remote,signal?:AbortSignal) {
  const sealed=await store.read(snapshot,{namespace:'issue-attachment-s3',reference:remote.id});
  if(!sealed) throw Error('Backup attachment storage credentials unavailable');
  return new S3Object(siteOutbound(outbound),remote,JSON.parse(sealed) as S3Credentials,remote.object).source(remote.size,signal);
}

async function reconcileDeletedAsset(snapshot:Pool,live:Pool,asset:Asset) {
  const thumbnail=asset.id.endsWith('.thumbnail');
  const id=asset.id.replace(/\.thumbnail$/,'');
  const reference = thumbnail ? "id=$1 AND coalesce(thumbnail_key_id,'')<>''" : '(id=$1 AND blob_id IS NULL) OR blob_id=$1';
  if ((await live.query(`SELECT 1 FROM issue_attachments WHERE ${reference} LIMIT 1`,[id])).rowCount) return false;
  if (thumbnail) await snapshot.query("UPDATE issue_attachments SET thumbnail_key_id='',thumbnail_done=true WHERE id=$1",[id]);
  else await snapshot.query(`DELETE FROM issue_attachments WHERE ${reference}`,[id]);
  return true;
}

export async function copyBackupAttachments(snapshot:Pool,live:Pool,source:string,destination:string,keys:SecretKeys,signal?:AbortSignal) {
  const names:string[]=[];
  let reconciled=false;
  const secrets=new SecretStore(keys);
  for await(const asset of assets(snapshot)) {
    signal?.throwIfAborted();
    const path=join(destination,asset.name);
    try {
      const input=await openLocal(source,asset).catch((error:unknown)=>{
        if(!missing(error) || !asset.remote) throw error;
        return remoteFile(live,snapshot,secrets,asset.remote,signal);
      });
      await pipeline(streamAttachment(input),createWriteStream(path,{mode:0o600,flags:'wx'}),{signal});
      names.push(asset.name);
    } catch (error) {
      signal?.throwIfAborted();
      if (!await reconcileDeletedAsset(snapshot,live,asset)) throw error;
      reconciled=true;
      await rm(path,{force:true});
    }
  }
  if (!reconciled) return {reconciled,names:names.map(name=>'attachments/'+name)};
  const stillReferenced = new Set<string>();
  for await (const asset of assets(snapshot)) stillReferenced.add(asset.name);
  const kept:string[]=[];
  for (const name of names) {
    if (stillReferenced.has(name)) kept.push('attachments/'+name);
    else await rm(join(destination,name),{force:true});
  }
  return {reconciled,names:kept};
}

async function validateAsset(directory:string,asset:Asset,keys:SecretKeys,sync:boolean,signal?:AbortSignal) {
  const file=await openLocal(directory,asset);
  try {
    if(!asset.sealed) {
      if(file.size!==asset.size) throw Error('Backup attachment size does not match');
      return;
    }
    if(asset.keyId && await attachmentKeyVersion(file)!==asset.keyId)
      throw Error('Backup attachment key version does not match');
    const plain=await unsealAttachment(file,keys,asset.id);
    if(asset.size!==undefined && plain.size!==asset.size) throw Error('Backup attachment size does not match');
    // Reading every chunk verifies its authentication tag without writing its plaintext to disk.
    const chunk=256*1024;
    if(!plain.size) await plain.read(0,0);
    for(let offset=0;offset<plain.size;offset+=chunk) {
      signal?.throwIfAborted();
      await plain.read(offset,Math.min(chunk,plain.size-offset));
    }
  } finally {
    await file.close();
    if(sync) await syncPath(join(directory,asset.name));
  }
}

export async function validateBackupAttachments(snapshot:Pool,directory:string,keys:SecretKeys,sync=false,signal?:AbortSignal) {
  const expected=new Set<string>();
  for await(const asset of assets(snapshot)) {
    signal?.throwIfAborted();
    await validateAsset(directory,asset,keys,sync,signal);
    expected.add(asset.name);
  }
  for await (const file of await opendir(directory))
    if (!file.isFile() || !expected.has(file.name)) throw Error('Archive contains an unexpected attachment');
  if (sync) await syncPath(directory);
}

export async function validateBackupKeys(snapshot:Pool,keys:SecretKeys) {
  const {rows}=await snapshot.query<{namespace:string;reference:string}>('SELECT namespace,reference FROM integration_secrets');
  const secrets=new SecretStore(keys);
  for(const {namespace,reference} of rows) await secrets.read(snapshot,{namespace,reference});
}

export async function detachBackupS3(snapshot:Pool) {
  // The restored volume contains every blob. Do not run archived pending
  // deletes or let either site change objects still used by the other site.
  await snapshot.query(`UPDATE issue_attachment_settings SET s3_store_id=NULL,rotation_target=NULL;
    TRUNCATE issue_attachment_s3_objects,issue_attachment_s3_retired_objects`);
}
