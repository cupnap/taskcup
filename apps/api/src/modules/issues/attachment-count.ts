export const attachmentCountSql = 'coalesce(i.attachment_count,(SELECT count(*)::int FROM issue_attachments a WHERE a.issue_id=i.id))';

export const selectedAttachmentCount = Symbol('selectedAttachmentCount');
