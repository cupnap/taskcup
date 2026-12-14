import {createHash} from 'node:crypto';
import {ApiError,Database} from '../../core';
import type {SecretStore} from '../secrets';
import type {JobRow} from './jobs';
import type {ProviderRemoteState,ProviderResponse} from './providers/remote-http';

export type RemoteCheckpoint = {
  cursor:string|null;
  page:number;
  chunks:number;
  bytes:number;
  rows:number;
  done:boolean;
};

const initial:RemoteCheckpoint = {cursor:null,page:0,chunks:0,bytes:0,rows:0,done:false};
const chunkSize = 1024*1024;
const interrupted = () => new ApiError(409,'IMPORT_CANCELLED','Import validation was interrupted');

export class RemoteSnapshot implements ProviderRemoteState {
  readonly start:RemoteCheckpoint;
  private readonly buffer = Buffer.allocUnsafe(chunkSize);
  private readonly savedRequests = new Set<string>();
  private used = 0;
  private chunks:number;
  private bytes:number;
  private rows:number;
  private done = false;

  constructor(private readonly db:Database,private readonly secrets:SecretStore,private readonly job:JobRow,
    private readonly lease:string,private readonly limit:number) {
    this.start = job.remote_checkpoint ?? initial;
    this.chunks = this.start.chunks;
    this.bytes = this.start.bytes;
    this.rows = this.start.rows;
    this.done = this.start.done;
  }

  async collect(produce:AsyncIterable<unknown>) {
    if (this.done) return;
    // Only the unfinished page has receipts. Later pages populate this set as
    // each response commits, before another request can use the same key.
    const {rows} = await this.db.pool.query<{request_key:string}>(
      'SELECT request_key FROM import_remote_responses WHERE job_id=$1 AND page=$2',[this.job.id,this.start.page],
    );
    for (const {request_key} of rows) this.savedRequests.add(request_key);
    if (!this.bytes) await this.append('{"issues":[');
    const destination = this.job.remote?.destination;
    for await (const row of produce) {
      const issue = destination && row && typeof row === 'object' && !Array.isArray(row)
        ? {...row,projectKey:destination.key,projectName:destination.name} : row;
      await this.append((this.rows ? ',' : '')+JSON.stringify(issue));
      this.rows++;
    }
    if (!this.done) throw Error('Remote import ended without a final checkpoint');
  }

  private async append(value:string) {
    const bytes=Buffer.from(value);
    this.bytes += bytes.length;
    if (this.bytes>this.limit)
      throw new ApiError(413,'IMPORT_SOURCE_TOO_LARGE','Source exceeds the configured import size limit');
    for (let offset=0;offset<bytes.length;) {
      const copied=bytes.copy(this.buffer,this.used,offset,offset+chunkSize-this.used);
      offset += copied;
      this.used += copied;
      if (this.used===chunkSize) await this.flush();
    }
  }

  private async flush() {
    if (!this.used) return;
    const result=await this.db.pool.query(
      `WITH active AS (UPDATE import_jobs SET updated_at=clock_timestamp()
        WHERE id=$1 AND lease=$2 AND state='running' RETURNING id)
       INSERT INTO import_file_chunks(job_id,ordinal,bytes) SELECT id,$3,$4 FROM active
       ON CONFLICT (job_id,ordinal) DO UPDATE SET bytes=EXCLUDED.bytes`,
      [this.job.id,this.lease,this.chunks,this.buffer.subarray(0,this.used)],
    );
    if (!result.rowCount) throw interrupted();
    this.chunks++;
    this.used=0;
  }

  async completePage(page:number,next?:string) {
    const done = next === undefined;
    if (done) await this.append(']}');
    await this.flush();
    const checkpoint:RemoteCheckpoint = {cursor:next ?? null,page:page+1,chunks:this.chunks,bytes:this.bytes,rows:this.rows,done};
    await this.db.transaction(async tx => {
      const applied=await tx.client.query(
        `UPDATE import_jobs SET remote_checkpoint=$3,attempts=0,updated_at=clock_timestamp()
         WHERE id=$1 AND lease=$2 AND state='running'`,[this.job.id,this.lease,checkpoint],
      );
      if (!applied.rowCount) throw interrupted();
      await tx.client.query('DELETE FROM import_remote_responses WHERE job_id=$1 AND (page=$2 OR $3)',[this.job.id,page,done]);
      if (done) {
        await tx.client.query('DELETE FROM import_remote_visited WHERE job_id=$1',[this.job.id]);
        await tx.client.query('DELETE FROM import_file_chunks WHERE job_id=$1 AND ordinal>=$2',[this.job.id,this.chunks]);
      }
    });
    this.savedRequests.clear();
    this.done=done;
  }

  private requestKey(page:number,key:string) {
    return createHash('sha256').update(JSON.stringify([page,key])).digest('hex');
  }

  async read(page:number,key:string) {
    const requestKey=this.requestKey(page,key);
    if (!this.savedRequests.has(requestKey)) return;
    const stored=await this.secrets.read(this.db.pool,this.secret(requestKey));
    return stored ? JSON.parse(stored) as ProviderResponse : undefined;
  }

  async save(page:number,key:string,response:ProviderResponse) {
    const requestKey=this.requestKey(page,key);
    await this.db.transaction(async tx => {
      const {rows:[result]}=await tx.client.query<{active:boolean}>(
        `WITH active AS (UPDATE import_jobs SET attempts=0,updated_at=clock_timestamp()
           WHERE id=$1 AND lease=$2 AND state='running' RETURNING id),
         receipt AS (INSERT INTO import_remote_responses(job_id,request_key,page)
           SELECT id,$3,$4 FROM active ON CONFLICT DO NOTHING)
         SELECT EXISTS(SELECT FROM active) AS active`,
        [this.job.id,this.lease,requestKey,page],
      );
      if (!result?.active) throw interrupted();
      await this.secrets.put(tx.client,this.secret(requestKey),JSON.stringify(response));
    });
    this.savedRequests.add(requestKey);
  }

  async visited(page:number,ids:readonly string[]) {
    if (!ids.length) return new Set<string>();
    const keys = new Map(ids.map(id => [createHash('sha256').update(id).digest('hex'),id]));
    const {rows:[result]} = await this.db.pool.query<{active:boolean;visited:string[]}>(
      `WITH active AS (SELECT id FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR SHARE),
       remember AS (INSERT INTO import_remote_visited(job_id,source_id,page)
         SELECT id,source_id,$4 FROM active CROSS JOIN unnest($3::text[]) AS requested(source_id)
         ON CONFLICT DO NOTHING)
       SELECT EXISTS(SELECT FROM active) AS active,ARRAY(SELECT source_id FROM import_remote_visited
         WHERE job_id=$1 AND source_id=ANY($3::text[]) AND page<$4) AS visited`,[this.job.id,this.lease,[...keys.keys()],page],
    );
    if (!result?.active) throw interrupted();
    return new Set(result.visited.map(key => keys.get(key)!));
  }

  private secret(requestKey:string) {
    return {namespace:'import-remote-response',reference:this.job.id+':'+requestKey};
  }
}
