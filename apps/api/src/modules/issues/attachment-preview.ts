import { Controller, Get, Header, Inject, Param, Req, Res } from '@nestjs/common';
import { idSchema } from '@taskcup/shared';
import type { Response } from 'express';
import { ApiError, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { FixedReadQuota } from '../../core/api-admission';
import { ApiAdditionalResponse, ApiMediaType, ApiParam, ApiQuery } from '../../core/api-schema';
import { attachmentPreviewType, rasterPreviewType } from './attachment-preview-content';
import { AttachmentSettings } from './attachment-settings';
import { AttachmentStorage, storageMissing, streamAttachment } from './attachment-storage';
import { attachmentDisposition, attachmentRange, attachmentRequestSignal, attachmentStream, IssueAttachments } from './attachments';
import { emptyIssueQuery, IssueScopeErrors } from './scope';

const missingPreview = () => new ApiError(404, 'NOT_FOUND', 'Attachment preview not found');
const unavailable = () => new ApiError(503, 'ATTACHMENT_UNAVAILABLE', 'Attachment bytes are unavailable');
const policy = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox";

@Controller('issues/:issueKey/attachments/:attachmentId')
@IssueScopeErrors()
export class AttachmentPreviewController {
  constructor(
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
    @Inject(AttachmentSettings) private readonly settings: AttachmentSettings,
  ) {}

  @Get('preview')
  @Require('issue.view', 'issueKey')
  @UnscopedParams('attachmentId')
  @ApiMediaType('application/octet-stream')
  @FixedReadQuota('One attachment preview by id')
  @ApiAdditionalResponse(206, 416)
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', policy)
  @Header('Referrer-Policy', 'no-referrer')
  async preview(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown, @Res({passthrough: true}) res: Response,
  ) {
    parse(emptyIssueQuery, query);
    const attachment = await this.attachments.metadata(req.actor, key, id);
    const type = attachmentPreviewType(attachment.contentType);
    if (!type) throw missingPreview();
    const range = req.get('range');
    res.setHeader('Accept-Ranges', 'bytes');
    const {start, end} = attachmentRange(range, attachment.size, res);
    const file = await this.attachments.openFile(attachment.id, attachmentRequestSignal(res));
    if (file.size !== attachment.size) {
      await file.close();
      throw unavailable();
    }
    if (range) res.status(206).setHeader('Content-Range', `bytes ${start}-${end - 1}/${file.size}`);
    return attachmentStream(streamAttachment(file, start, end), {
      type, length: end - start, disposition: attachmentDisposition({...attachment, preview: true}),
    }, res);
  }

  @Get('thumbnail')
  @Require('issue.view', 'issueKey')
  @UnscopedParams('attachmentId')
  @ApiMediaType('image/webp')
  @FixedReadQuota('One attachment thumbnail by id')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', policy)
  @Header('Referrer-Policy', 'no-referrer')
  async thumbnail(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown, @Res({passthrough: true}) res: Response,
  ) {
    parse(emptyIssueQuery, query);
    const attachment = await this.attachments.metadata(req.actor, key, id);
    if (!rasterPreviewType(attachment.contentType) || !(await this.settings.get()).thumbnails) throw missingPreview();
    try {
      const file = await this.storage.open(attachment.id + '.thumbnail');
      return attachmentStream(streamAttachment(file), {type: 'image/webp', length: file.size}, res);
    } catch (error) {
      if (storageMissing(error)) throw missingPreview();
      throw error;
    }
  }
}
