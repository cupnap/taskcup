import {Inject,Injectable} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {IssueAttachments} from '../issues';
import type {JobRow} from './jobs';
import type {ImportItem} from './preview';
import {ImportWriter} from './writer';
import {ImportProviderConnections} from './provider-connections';

type Attachment = Extract<ImportItem,{kind:'attachment'}>;

function filename(url:string) {
  const last = new URL(url).pathname.split('/').at(-1) || 'attachment';
  try { return decodeURIComponent(last); }
  catch { return last; }
}

@Injectable()
export class ImportAttachments {
  private readonly client:ReturnType<typeof siteOutbound>;

  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(ImportWriter) private readonly writer:ImportWriter,
    @Inject(IssueAttachments) private readonly attachments:IssueAttachments,
    @Inject(ImportProviderConnections) private readonly providers:ImportProviderConnections,
  ) { this.client = siteOutbound(db.pool); }

  async transfer(job:JobRow,item:Attachment,lease:string,signal:AbortSignal,
    finish:(tx:Transaction)=>Promise<void>) {
    const digest = createHash('sha256').update(item.file.uri).digest('hex');
    const target = await this.db.transaction(async tx => {
      const actor = await this.writer.actor(tx,job);
      const issue = await this.writer.issueForRow(tx,actor,job,item.row);
      if (!issue) return null;
      await this.access.requireProject(actor,'issue.attach',issue.projectId,tx.client,issue.id);
      return issue;
    });
    if (!target) {
      await this.db.transaction(finish);
      return;
    }
    const saved = await this.db.pool.query(
      'SELECT 1 FROM import_attachment_sources WHERE issue_id=$1 AND digest=$2',[target.id,digest],
    );
    if (saved.rowCount) {
      await this.db.transaction(finish);
      return;
    }

    const maxResponseBytes = await this.attachments.uploadLimit();
    let response;
    try {
      const headers = job.remote && await this.providers.headersForAttachment(job.actor_id,job.project_id,job.remote,item.file.uri);
      response = await this.client.request(item.file.uri,{maxRedirects:headers ? 0 : 3,signal,maxResponseBytes,
        headers:headers || undefined});
      if (headers && response.headers.location && [301,302,303,307,308].includes(response.status)) {
        const initial = new URL(item.file.uri);
        const next = URL.parse(response.headers.location,initial);
        if (!next || initial.protocol === 'https:' && next.protocol !== 'https:')
          throw new ApiError(400,'IMPORT_ATTACHMENT_FAILED','Attachment redirect is invalid');
        response = await this.client.request(next.href,{maxRedirects:2,signal,maxResponseBytes});
      }
    } catch (error) {
      if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code === 'OUTBOUND_SIZE')
        throw new ApiError(400,'IMPORT_ATTACHMENT_FAILED','Attachment exceeds the configured size limit');
      throw error;
    }
    if (response.status < 200 || response.status >= 300 || !response.body.length)
      throw new ApiError(response.status >= 500 ? 503 : 400,'IMPORT_ATTACHMENT_FAILED','Attachment could not be downloaded');
    const name = item.file.name ?? filename(item.file.uri);
    await this.attachments.withBuffers([{name,content:response.body}],select => this.db.transaction(async tx => {
      const locked = await tx.client.query(
        "SELECT id FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR UPDATE",[job.id,lease],
      );
      if (!locked.rowCount) return;
      const actor = await this.writer.actor(tx,job);
      const issue = await this.writer.issueForRow(tx,actor,job,item.row);
      if (!issue) {
        await finish(tx);
        return;
      }
      await this.access.requireProject(actor,'issue.attach',issue.projectId,tx.client,issue.id);
      const prepared = await select(tx);
      if (!prepared.names.length)
        throw new ApiError(400,'IMPORT_ATTACHMENT_FAILED','Attachment exceeds the configured size limit');
      const claimed = await tx.client.query(
        'INSERT INTO import_attachment_sources(issue_id,digest) VALUES($1,$2) ON CONFLICT DO NOTHING',[issue.id,digest],
      );
      if (claimed.rowCount) await this.db.withEventSink({...tx,publish:() => undefined},() => prepared.add(actor,issue.id));
      await finish(tx);
    }));
  }
}
