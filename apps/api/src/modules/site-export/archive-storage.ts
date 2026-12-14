import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { databaseStream } from '../../core/database-transport';

export function generationDirectory(root:string,generation:string) {
  return join(root,'.taskcup-attachment-'+generation);
}

export async function activeAttachmentGeneration(db:Pick<PoolClient,'query'>) {
  const {rows:[row]}=await db.query<{generation:string}>('SELECT generation FROM site_export_attachment_storage WHERE singleton');
  return row?.generation ?? null;
}

export async function activeAttachmentDirectory(db:Pick<PoolClient,'query'>,root:string) {
  const generation=await activeAttachmentGeneration(db);
  if (!generation) return root;
  const path=generationDirectory(root,generation);
  if (!(await lstat(path)).isDirectory()) throw Error('Restored attachment volume is unavailable');
  return path;
}

export async function configureActiveAttachmentDirectory(root=process.env.ATTACHMENTS_DIR) {
  if(!root) return;
  const db=new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000,stream:databaseStream()});
  try {
    const path=await activeAttachmentDirectory(db,root);
    process.env.ATTACHMENTS_DIR=path;
    return path;
  }
  finally { await db.end(); }
}
