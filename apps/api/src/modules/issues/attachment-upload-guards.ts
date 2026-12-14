import {Inject,Injectable,type CallHandler,type CanActivate,type ExecutionContext} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {AccessService,ApiError,Database,type ActorRequest} from '../../core';
import {requireSiteFeature} from '../../core/site-settings';
import {AttachmentSettings} from './attachment-settings';
import {encryptedUploadStaging} from './attachment-upload-stage';
import {IssueReader} from './reader';

@Injectable()
export class IssueAttachmentAccess implements CanActivate {
  constructor(
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
  ) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<ActorRequest>();
    const {projectId, id} = await this.reader.find(req.actor, {key: String(req.params.issueKey)});
    await this.access.requireProject(req.actor, 'issue.attach', projectId, undefined, id);
    await requireSiteFeature(this.db.pool, 'attachments', false);
    return true;
  }
}

@Injectable()
export class AttachmentUploadInterceptor {
  constructor(@Inject(AttachmentSettings) private readonly settings: AttachmentSettings) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<ActorRequest>();
    const limit = await this.settings.uploadLimit();
    const Multipart = FileInterceptor('file', {
      storage: encryptedUploadStaging,
      defParamCharset: 'utf8',
      limits: {fileSize: limit + 1, files: 1, fields: 0, parts: 2},
    });
    try {
      return await new Multipart().intercept(context, next);
    } catch (error) {
      if (!request.complete && (request.aborted || request.destroyed))
        throw new ApiError(499, 'UPLOAD_INTERRUPTED', 'Attachment upload was interrupted');
      throw error;
    }
  }
}
