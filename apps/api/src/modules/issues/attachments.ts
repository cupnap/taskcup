import {attachmentRequestSignal, attachmentStream, unavailableAttachment} from './attachment-response';
import {AttachmentUploadInterceptor,IssueAttachmentAccess} from './attachment-upload-guards';
import { ApiAdditionalResponse, ApiMediaType, ApiParam, ApiQuery, ApiResponse, ApiUpload } from '../../core/api-schema';
import {
  Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Logger, Param, Post, Req, Res,
  UploadedFile, UseGuards, UseInterceptors, type OnModuleDestroy, type OnModuleInit,
} from '@nestjs/common';
import {
  idSchema, issueAttachmentPageSchema, issueAttachmentSchema, pageResultSchema, type Actor, type DeliveredEvent, type IssueAttachment, type IssueSummary,
} from '@taskcup/shared';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { AccessService, ApiError, Database, EventBus, parse, Require, UnscopedParams, type ActorRequest, type Transaction } from '../../core';
import { FixedReadQuota } from '../../core/api-admission';
import { wakeWorkOnCommit } from '../../core/database';
import { queryPage } from '../../core/pagination';
import {requireSiteFeature} from '../../core/site-settings';
import { attachmentName, cleanAttachmentDisplayName } from './attachment-names';
import { AttachmentSettings, attachmentThumbnailWork } from './attachment-settings';
import { AttachmentS3, attachmentS3Work } from './attachment-s3';
import { classifyAttachment } from './attachment-preview-content';
import { openStagedUpload, type StagedUpload } from './attachment-upload-stage';
import { AttachmentStorage, storageMissing, streamAttachment } from './attachment-storage';
import { recordIssueChanges, recordIssueChangesFrom } from './changes';
import { emptyIssueQuery, IssueScopeErrors } from './scope';
import {IssueReader, visibleIssues, type IssueConnection} from './reader';

type StoredUpload = {id: string; keyVersion: string; name: string; size: number; contentType: string; preview: boolean};
type OmissionReason = 'disabled' | 'tooLarge';
export type OmittedMailUpload = {name: string; reason: OmissionReason};
export type SelectMailUploads = (tx: Transaction) => Promise<{
  skipped: OmittedMailUpload[];
  names: string[];
  add: (actor: Actor, issueId: string) => Promise<IssueAttachment[]>;
}>;
export type StagedAttachmentBatch<K> = {
  ids: ReadonlyMap<K,string>;
  add(tx:Transaction,actor:Actor,issueId:string,selection?:ReadonlySet<string>):Promise<void>;
};

function omissionReason(settings: {enabled: boolean; maxBytes: number}, size: number): OmissionReason | undefined {
  if (!settings.enabled) return 'disabled';
  if (size > settings.maxBytes) return 'tooLarge';
}

const columns = `
  a.id,a.issue_id AS "issueId",a.name,a.content_type AS "contentType",a.size,a.preview,
  CASE WHEN a.preview AND a.size<=20971520 AND a.content_type IN ('image/png','image/jpeg','image/gif','image/webp') THEN
    CASE WHEN NOT a.thumbnail_done THEN 'pending' WHEN a.thumbnail_key_id='' THEN 'unavailable' ELSE 'ready' END
  ELSE 'unavailable' END AS "thumbnailStatus",
  a.created_at AS "createdAt",jsonb_build_object('id',author.id,'name',coalesce(a.external_author,author.name)) AS author`;
export const attachmentContentVisible = (projectSql: string) =>
  projectSql + " NOT IN (SELECT policy_blocked_projects('attachments'))";

const missingAttachment = () => new ApiError(404, 'NOT_FOUND', 'Attachment not found');
export function attachmentDisposition(attachment: Pick<IssueAttachment, 'name' | 'preview'>) {
  const mode = attachment.preview ? 'inline' : 'attachment';
  const ascii = attachment.name.replace(/[^a-zA-Z0-9._ -]/g, '_');
  const utf8 = encodeURIComponent(attachment.name).replace(/['()*!]/g,
    (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

@Injectable()
export class IssueAttachments implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IssueAttachments.name);
  private unsubscribe?: () => void;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(EventBus) private readonly events: EventBus,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
    @Inject(AttachmentSettings) private readonly settings: AttachmentSettings,
    @Inject(AttachmentS3) private readonly s3: AttachmentS3,
  ) {}

  uploadLimit() {
    return this.settings.uploadLimit();
  }

  onModuleInit() {
    this.unsubscribe = this.events.subscribe((event) => this.cleanup(event), {
      mode: 'durable', name: 'issues.attachments.cleanup',
      types: ['issue.attachment.deleted', 'issue-ops.trash.purged', 'issue.deleted'],
    });
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  private async cleanup(event: DeliveredEvent) {
    if (event.type === 'issue.attachment.deleted') {
      for (const attachmentId of event.payload.attachmentIds ?? [event.payload.attachmentId]) {
        const {rows: [mapping]} = await this.db.pool.query<{blob_id: string}>(
          'SELECT blob_id FROM issue_ops_attachment_cleanup WHERE attachment_id=$1', [attachmentId],
        );
        await this.removeUnusedBlob(mapping?.blob_id ?? attachmentId, this.db.pool);
        if (mapping) await this.removeStored(attachmentId);
        if (mapping) await this.db.pool.query('DELETE FROM issue_ops_attachment_cleanup WHERE attachment_id=$1', [attachmentId]);
      }
    }
    if (event.type === 'issue-ops.trash.purged') {
      this.db.wakeWork(attachmentS3Work);
      const {rows} = await this.db.pool.query<{attachment_id: string; blob_id: string}>(
        'SELECT attachment_id,blob_id FROM issue_ops_attachment_cleanup WHERE purge_batch_id=$1',
        [event.payload.batchId],
      );
      for (const {attachment_id,blob_id} of rows) {
        await this.removeUnusedBlob(blob_id, this.db.pool);
        if (attachment_id !== blob_id) await this.removeStored(attachment_id);
        await this.db.pool.query('DELETE FROM issue_ops_attachment_cleanup WHERE attachment_id=$1',[attachment_id]);
      }
    }
    if (event.type === 'issue.deleted') {
      // The issue is already invisible. Keep its metadata until every remove succeeds.
      await this.db.transaction(async ({client}) => {
        const {rows} = await client.query<{blob_id: string}>(
          `DELETE FROM issue_attachments a USING issues i
           WHERE (i.id=a.issue_id OR i.id=a.held_issue_id) AND i.id=$1 AND i.deleted_at IS NOT NULL AND i.trash_root IS NULL
           RETURNING coalesce(a.blob_id,a.id) AS blob_id`,
          [event.payload.issueId],
        );
        for (const {blob_id: blob} of rows) await this.removeUnusedBlob(blob, client);
        if (rows.length) wakeWorkOnCommit(client,attachmentS3Work);
      });
    }
  }

  private async removeUnusedBlob(id: string, client: Pick<Database['pool'], 'query'>) {
    const {rowCount} = await client.query('SELECT 1 FROM issue_attachments WHERE id=$1 OR blob_id=$1 LIMIT 1', [id]);
    if (!rowCount) await this.removeStored(id);
  }

  async clone(tx: Transaction, actor: Actor, projectId: string, sourceId: string, issueId: string, sourceProjectId=projectId) {
    await this.access.requireProject(actor, 'issue.attach', projectId, tx.client, issueId);
    if ((await tx.client.query(
      "SELECT 1 FROM policy_blocked_projects('attachments') WHERE policy_blocked_projects=ANY($1::uuid[])", [[projectId,sourceProjectId]],
    )).rowCount) throw missingAttachment();
    const copied = await recordIssueChangesFrom(tx, actor.id, {
      cte: `copied AS (
        INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview,blob_id,key_id,sealed)
        SELECT gen_random_uuid(),$2,$3,a.name,a.content_type,a.size,a.preview,coalesce(a.blob_id,a.id),a.key_id,a.sealed
        FROM issue_attachments a WHERE a.issue_id=$1 RETURNING *
      )`,
      sql: `SELECT a.issue_id,'attachment' AS field,NULL::jsonb AS before,
        jsonb_build_object('id',a.id,'issueId',a.issue_id,'name',a.name,'contentType',a.content_type,
          'size',a.size,'preview',a.preview,'createdAt',a.created_at,
          'author',jsonb_build_object('id',author.id,'name',author.name)) AS after
        FROM copied a JOIN users author ON author.id=a.author_id`,
      values:[sourceId,issueId,actor.id],
    });
    // Copies share the existing encrypted object and need no second upload.
    await tx.client.query(`DELETE FROM issue_attachment_s3_objects o USING issue_attachments a
      WHERE o.attachment_id=a.id AND a.issue_id=$1 AND a.blob_id IS NOT NULL AND o.state='pending'`,[issueId]);
    if (copied.rowCount) wakeWorkOnCommit(tx.client, attachmentThumbnailWork);
  }

  private async removeStored(id: string) {
    await this.storage.remove(id);
    await this.storage.remove(id + '.thumbnail');
  }

  async list(actor: Actor, key: string, query: unknown,
    options?:{connection:IssueConnection; origin:string},
  ) {
    const page = parse(issueAttachmentPageSchema, query);
    const keys = {
      newest: [{column: 'createdAt', direction: 'desc'}],
      oldest: [{column: 'createdAt', direction: 'asc'}],
      name: [{column: 'name', direction: 'asc'}],
      size: [{column: 'size', direction: 'desc'}],
    } as const;
    const connection=options?.connection??this.db.pool;
    const issue = await this.reader.findReadable(actor, {key},connection);
    const visible = visibleIssues(this.access, actor, !!issue.archivedAt);
    return queryPage<IssueAttachment & {source?:string}>(this.db, {
      sql: `SELECT ${columns}${options?`,(${options.origin}) AS source`:''}
        FROM (${visible.sql}) i JOIN issue_attachments a ON a.issue_id=i.id
        JOIN users author ON a.author_id=author.id WHERE i.id=$${visible.values.length + 1} AND i.deleted_at IS NULL`,
      values: [...visible.values, issue.id],
    }, page, {keys: keys[page.sort], id: {column: 'id', direction: page.sort === 'oldest' ? 'asc' : 'desc'}},connection);
  }

  async add(actor: Actor, key: string, file: StagedUpload) {
    return this.addWithReceipt(actor,key,file,(_tx,_issueId,insert)=>insert());
  }

  async addWithReceipt<T extends {id:string}>(actor: Actor, key: string, file: StagedUpload,
    save:(tx:Transaction,issueId:string,insert:()=>Promise<IssueAttachment>)=>Promise<T>) {
    const name = attachmentName(file.originalname);
    const issue = await this.reader.find(actor, {key});
    await this.access.requireProject(actor, 'issue.attach', issue.projectId, undefined, issue.id);
    if (file.size > await this.settings.uploadLimit())
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Attachment exceeds upload size limit');
    const id = randomUUID();
    try {
      await this.storage.putSource(id, openStagedUpload(file));
      const upload = await this.inspectUpload(id, name);
      const saved=await this.db.transaction(tx=>save(tx,issue.id,()=>this.insertAttachment(tx,actor,issue.id,upload)));
      if (saved.id!==id) await this.reconcile(id);
      return saved;
    } catch (error) {
      await this.reconcile(id);
      throw error;
    }
  }

  async requireUploads(actor:Actor,projectId:string,client:IssueConnection=this.db.pool,issueId?:string) {
    await this.access.requireProject(actor,'issue.attach',projectId,client,issueId,'write');
    if ((await client.query('SELECT 1 FROM policy_blocked_projects(\'attachments\') WHERE policy_blocked_projects=$1',[projectId])).rowCount)
      throw missingAttachment();
  }

  async references(client:IssueConnection,issueId:string,ids:readonly string[]) {
    if (!ids.length) return [];
    const {rows}=await client.query<Pick<IssueAttachment,'id'|'name'>>(`SELECT a.id,a.name FROM issue_attachments a
      JOIN issues i ON i.id=a.issue_id
      WHERE a.issue_id=$1 AND a.id=ANY($2::uuid[]) AND i.project_id NOT IN (SELECT policy_blocked_projects('attachments'))`,[issueId,ids]);
    return rows;
  }

  // The encrypted spools and byte classification are shared with direct issue upload.
  async withStagedUploads<F extends StagedUpload,T>(files:readonly F[],work:(batch:StagedAttachmentBatch<F>)=>Promise<T>,
    rejected?:(file:F,error:unknown)=>void) {
    const limit=await this.uploadLimit();
    const ids=new Map<F,string>();
    const uploads:StoredUpload[]=[];
    try {
      for (const file of files) {
        try {
          if (file.size>limit) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Attachment exceeds upload size limit');
          const name=attachmentName(file.originalname);
          const id=randomUUID();
          ids.set(file,id);
          await this.storage.putSource(id,openStagedUpload(file));
          uploads.push(await this.inspectUpload(id,name));
        } catch (error) {if (!rejected) throw error;rejected(file,error);}

      }
      return await work({ids,add:async (tx,actor,issueId,selection)=>{
        const chosen=selection?uploads.filter(file=>selection.has(file.id)):uploads;
        const total=chosen.reduce((bytes,file)=>bytes+file.size,0);
        if (total>await this.settings.uploadLimit(tx.client))
          throw new ApiError(413,'PAYLOAD_TOO_LARGE','Attachments exceed the submission size limit');
        if (chosen.length) {
          const issue=await this.reader.find(actor,{id:issueId},tx.client,true);
          await this.requireUploads(actor,issue.projectId,tx.client,issue.id);
          for (const upload of chosen) await this.storeAttachment(tx,actor,issue,upload);
        }
      }});
    } finally {
      for (const id of ids.values()) await this.reconcile(id);
    }
  }

  // Stage outside the receipt transaction, then recheck the policy under a shared lock.
  async withBuffers<T>(files: readonly {name: string; content: Buffer}[], work: (select: SelectMailUploads) => Promise<T>) {
    const settings = await this.settings.get();
    const uploads: StoredUpload[] = [];
    const omitted: OmittedMailUpload[] = [];
    const staged: string[] = [];
    try {
      for (const [index, file] of files.entries()) {
        const name = cleanAttachmentDisplayName(file.name).replace(/[\p{Cc}\p{Cs}]/gu, '').trim() || 'attachment-' + (index + 1);
        const reason = omissionReason(settings, file.content.length);
        if (reason) {
          omitted.push({name, reason});
          continue;
        }
        const id = randomUUID();
        staged.push(id);
        await this.storage.putBytes(id, file.content);
        uploads.push(await this.inspectUpload(id, name));
      }
      return await work(async tx => {
        const current = await this.settings.get(tx.client, true);
        const skipped = [...omitted];
        const accepted = uploads.filter(({name, size}) => {
          const reason = omissionReason(current, size);
          if (reason) skipped.push({name, reason});
          return !reason;
        });
        return {skipped, names: accepted.map(file => file.name), add: async (actor, issueId) => {
          const inserted:IssueAttachment[]=[];
          for (const upload of accepted) inserted.push(await this.insertAttachment(tx, actor, issueId, upload));
          return inserted;
        }};
      });
    } finally {
      for (const id of staged) await this.reconcile(id);
    }
  }

  async archiveItems(actor: Actor, key: string) {
    const issue = await this.reader.findReadable(actor, {key});
    const visible = visibleIssues(this.access, actor, !!issue.archivedAt);
    // Capture all names in one statement so a deletion on a later page can be reported.
    const {rows} = await this.db.pool.query<Pick<IssueAttachment, 'id' | 'name' | 'size' | 'createdAt'>>(
      `SELECT a.id,a.name,a.size,a.created_at AS "createdAt"
       FROM (${visible.sql}) i JOIN issue_attachments a ON a.issue_id=i.id
       WHERE i.id=$${visible.values.length + 1} AND i.deleted_at IS NULL ORDER BY a.created_at DESC,a.id DESC`,
      [...visible.values, issue.id],
    );
    return rows;
  }

  async exists(id: string) {
    const {rowCount} = await this.db.pool.query('SELECT 1 FROM issue_attachments WHERE id=$1', [id]);
    return !!rowCount;
  }

  async restoreProjectAttachment(tx:Transaction,projectId:string,entry:{
    issueId:string;authorId:string;name:string;createdAt:Date;attachmentId?:string;
  },source:Parameters<AttachmentStorage['putSource']>[1]) {
    await requireSiteFeature(tx.client,'attachments');
    if (source.size>await this.settings.uploadLimit(tx.client)) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Attachment exceeds upload size limit');
    if ((await tx.client.query('SELECT 1 FROM policy_blocked_projects(\'attachments\') WHERE policy_blocked_projects=$1',[projectId])).rowCount)
      throw unavailableAttachment();
    const id = entry.attachmentId ?? randomUUID();
    if (entry.attachmentId && (await tx.client.query('SELECT 1 FROM issue_attachments WHERE id=$1',[id])).rowCount)
      throw new ApiError(409,'CONFLICT','Attachment identifier is already in use');
    await this.storage.putSource(id,source,!!entry.attachmentId);
    try {
      const name = cleanAttachmentDisplayName(entry.name).replace(/[\p{Cc}\p{Cs}]/gu,'').trim() || 'attachment';
      const upload = await this.inspectUpload(id,name);
      if (!(await this.settings.acceptsKey(tx.client,upload.keyVersion))) throw unavailableAttachment();
      await tx.client.query(`
        INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview,key_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[
        id,entry.issueId,entry.authorId,name,upload.contentType,upload.size,upload.preview,upload.keyVersion,entry.createdAt,
      ]);
      wakeWorkOnCommit(tx.client,attachmentS3Work);
      if (upload.preview) wakeWorkOnCommit(tx.client, attachmentThumbnailWork);
      return id;
    } catch (error) {
      await this.storage.remove(id);
      throw error;
    }
  }

  discardRestoredProjectAttachment(id:string) {
    return this.removeStored(id);
  }

  private async inspectUpload(id: string, name: string): Promise<StoredUpload> {
    const file = await this.storage.open(id);
    try {
      return {id, name, size: file.size, keyVersion: this.storage.activeKey, ...await classifyAttachment(file, name)};
    } finally {
      await file.close();
    }
  }

  private async insertAttachment(tx: Transaction, actor: Actor, issueId: string, upload: StoredUpload) {
    const current = await this.reader.find(actor, {id: issueId}, tx.client, true);
    await this.access.requireProject(actor, 'issue.attach', current.projectId, tx.client, current.id);
    return this.storeAttachment(tx,actor,current,upload);
  }

  private async storeAttachment(tx: Transaction, actor: Actor, current: IssueSummary, upload: StoredUpload) {
    const {id, name, size, contentType, preview, keyVersion} = upload;
    if (!(await this.settings.acceptsKey(tx.client, keyVersion))) throw unavailableAttachment();
    await requireSiteFeature(tx.client, 'attachments');
    if (size > await this.settings.uploadLimit(tx.client))
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Attachment exceeds upload size limit');
    const {rows: [attachment]} = await tx.client.query<IssueAttachment>(
      `WITH a AS (
        INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview,key_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
      ) SELECT ${columns} FROM a JOIN users author ON a.author_id=author.id`,
      [id, current.id, actor.id, name, contentType, size, preview, keyVersion],
    );
    await recordIssueChanges(tx, current, actor.id, [{field: 'attachment', before: null, after: attachment}]);
    wakeWorkOnCommit(tx.client,attachmentS3Work);
    tx.publish({type: 'issue.attachment.added', payload: {projectId: current.projectId, issueId: current.id, attachmentId: id, actorId: actor.id}});
    return attachment!;
  }

  private async reconcile(id: string) {
    try {
      // A lost connection can report an error while COMMIT has reached PostgreSQL.
      const {rowCount} = await this.db.pool.query('SELECT 1 FROM issue_attachments WHERE id=$1', [id]);
      if (!rowCount) await this.storage.remove(id);
    } catch {
      this.log.warn('Could not reconcile attachment ' + id);
    }
  }

  async metadata(actor: Actor, key: string, input: string, client: IssueConnection = this.db.pool) {
    const id = parse(idSchema, input);
    const issue = await this.reader.findReadable(actor, {key}, client);
    const visible = visibleIssues(this.access, actor, !!issue.archivedAt);
    const {rows: [attachment]} = await client.query<IssueAttachment>(
      `SELECT ${columns}
       FROM (${visible.sql}) i JOIN issue_attachments a ON a.issue_id=i.id
       JOIN users author ON a.author_id=author.id
       WHERE i.id=$${visible.values.length + 1} AND a.id=$${visible.values.length + 2} AND i.deleted_at IS NULL
         AND ${attachmentContentVisible('i.project_id')}`,
      [...visible.values, issue.id, id],
    );
    if (!attachment) throw missingAttachment();
    return attachment;
  }

  async openFile(id: string, signal?: AbortSignal, snapshot = false) {
    const {rows:[mapping]} = await this.db.pool.query<{blob_id: string | null}>(
      'SELECT blob_id FROM issue_attachments WHERE id=$1', [id],
    );
    id = mapping?.blob_id ?? id;
    try {
      return await this.storage.open(id, async () => {
        const remote = await this.s3.open(id, signal);
        return remote && snapshot && signal ? this.storage.snapshot(remote, signal) : remote;
      });
    } catch (error) {
      if (storageMissing(error)) throw missingAttachment();
      if (error instanceof ApiError) throw error;
      throw unavailableAttachment();
    }
  }

  async download(actor: Actor, key: string, id: string, req: ActorRequest, res: Response) {
    const attachment = await this.metadata(actor, key, id);
    res.setHeader('Accept-Ranges', 'bytes');
    const {start, end} = attachmentRange(req.get('range'), attachment.size, res);
    const file = await this.openFile(attachment.id, attachmentRequestSignal(res));
    if (file.size !== attachment.size) {
      await file.close();
      throw unavailableAttachment();
    }
    if (req.get('range')) res.status(206).setHeader('Content-Range', `bytes ${start}-${end - 1}/${file.size}`);
    return attachmentStream(streamAttachment(file, start, end), {
      type: attachment.contentType,
      length: end - start,
      disposition: attachmentDisposition(attachment),
    }, res);
  }

  // Tool clients read attachment bytes in bounded chunks instead of an HTTP range.
  async readRange(actor: Actor, key: string, id: string, range: {offset: number; limit: number}) {
    const attachment = await this.metadata(actor, key, id);
    if (range.offset > attachment.size) throw new ApiError(400, 'INVALID_INPUT', 'Offset exceeds attachment length');
    const file = await this.openFile(attachment.id);
    if (file.size !== attachment.size) {
      await file.close();
      throw unavailableAttachment();
    }
    return streamAttachment(file, range.offset, Math.min(attachment.size, range.offset + range.limit));
  }

  async remove(actor: Actor, key: string, input: string) {
    const id = parse(idSchema, input);
    await this.db.transaction(async (tx) => {
      const issue = await this.reader.find(actor, {key}, tx.client, true);
      await this.access.requireProject(actor, 'issue.attach', issue.projectId, tx.client, issue.id);
      if (!(await this.removeFromIssue(tx,actor,issue,[id]))) throw missingAttachment();
    });
  }

  async removeMatching(actor: Actor, key: string, match: (tx:Transaction,name:string) => Promise<boolean>) {
    await this.db.transaction(async tx => {
      const issue = await this.reader.find(actor,{key},tx.client,true);
      await this.access.requireProject(actor,'issue.attach',issue.projectId,tx.client,issue.id);
      const {rows} = await tx.client.query<{id:string;name:string}>(
        'SELECT id,name FROM issue_attachments WHERE issue_id=$1 ORDER BY id LIMIT 101',[issue.id],
      );
      if (rows.length>100) throw new ApiError(422,'AUTOMATION_LIMIT','Too many attachments for one action');
      const ids = [];
      for (const row of rows) if (await match(tx,row.name)) ids.push(row.id);
      if (ids.length) await this.removeFromIssue(tx,actor,issue,ids);
    });
  }

  private async removeFromIssue(tx: Transaction, actor: Actor, issue: IssueSummary, ids: string[]) {
    const {rows} = await tx.client.query<IssueAttachment>(
      `WITH a AS (DELETE FROM issue_attachments WHERE id=ANY($1::uuid[]) AND issue_id=$2 RETURNING *),
       mapped AS (
         INSERT INTO issue_ops_attachment_cleanup(attachment_id,blob_id)
         SELECT id,blob_id FROM a WHERE blob_id IS NOT NULL
       )
       SELECT ${columns} FROM a JOIN users author ON a.author_id=author.id ORDER BY a.id`, [ids,issue.id],
    );
    if (!rows.length) return false;
    await recordIssueChanges(tx,issue,actor.id,rows.map(attachment=>({field:'attachment',before:attachment,after:null})));
    wakeWorkOnCommit(tx.client,attachmentS3Work);
    const attachmentIds = rows.map(attachment=>attachment.id);
    tx.publish({type:'issue.attachment.deleted',payload:{
      projectId:issue.projectId,issueId:issue.id,actorId:actor.id,attachmentId:attachmentIds[0]!,
      ...(attachmentIds.length>1 && {attachmentIds}),
    }});
    return true;
  }
}

export function attachmentRange(header: string | undefined, size: number, res: Response) {
  if (!header) return {start: 0, end: size};
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  const first = parts?.[1];
  const last = parts?.[2];
  if (parts && (first || last) && size > 0) {
    const start = first ? Number(first) : Math.max(0, size - Number(last));
    const end = first && last ? Math.min(size, Number(last) + 1) : size;
    if (start < end) return {start, end};
  }
  res.setHeader('Content-Range', 'bytes */' + size);
  throw new ApiError(416, 'INVALID_RANGE', 'Attachment byte range is not satisfiable');
}

@Controller('issues/:issueKey/attachments')
@IssueScopeErrors()
export class IssueAttachmentsController {
  constructor(@Inject(IssueAttachments) private readonly attachments: IssueAttachments) {}

  @Get()
  @ApiResponse(pageResultSchema(issueAttachmentSchema))
  @Require('issue.view', 'issueKey')
  list(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(issueAttachmentPageSchema) query: unknown) {
    return this.attachments.list(req.actor, key, query);
  }

  @ApiAdditionalResponse(409, 413)
  @ApiUpload('file')
  @ApiResponse(issueAttachmentSchema)
  @Post()
  @Require('issue.view', 'issueKey')
  @UseGuards(IssueAttachmentAccess)
  @UseInterceptors(AttachmentUploadInterceptor)
  async add(@Req() req: ActorRequest, @Param('issueKey') key: string, @UploadedFile() file?: StagedUpload) {
    if (!file) throw new ApiError(400, 'INVALID_INPUT', 'Attach one file using the file field');
    try {
      return await this.attachments.add(req.actor, key, file);
    } finally {
      await rm(file.path, {force: true});
    }
  }

  @Get(':attachmentId/meta')
  @UnscopedParams('attachmentId')
  @Require('issue.view', 'issueKey')
  @ApiResponse(issueAttachmentSchema)
  metadata(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.attachments.metadata(req.actor, key, id);
  }

  @ApiMediaType('application/octet-stream')
  @FixedReadQuota('One attachment by id, including byte ranges')
  @ApiAdditionalResponse(206, 416)
  @Get(':attachmentId')
  @UnscopedParams('attachmentId')
  @Require('issue.view', 'issueKey')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  download(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown, @Res({passthrough: true}) res: Response) {
    parse(emptyIssueQuery, query);
    return this.attachments.download(req.actor, key, id, req, res);
  }

  @Delete(':attachmentId')
  @UnscopedParams('attachmentId')
  @Require('issue.view', 'issueKey')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string) {
    return this.attachments.remove(req.actor, key, id);
  }
}

export {attachmentRequestSignal, attachmentStream} from './attachment-response';
