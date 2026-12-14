import type { AuditEntry } from '@taskcup/shared';
import type { MessageKey } from '../../i18n';

const operations: Readonly<Record<string, MessageKey>> = {
  POST: 'integrations.operation.create',
  PUT: 'integrations.operation.update',
  PATCH: 'integrations.operation.update',
  DELETE: 'integrations.operation.delete',
};

export function auditOperation(entry: AuditEntry): MessageKey | undefined {
  if (entry.via==='mcp') return undefined;
  return operations[entry.details.method.toUpperCase()];
}
