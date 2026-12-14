import { expect, it } from 'vitest';
import type { AuditEntry } from '@taskcup/shared';
import { auditOperation } from './audit-context';

const entry = (method: string, route: string): AuditEntry => ({
  id: 'e1', at: '2026-11-28T11:24:00Z', actorId: 'u1', via: 'session', pluginKey: null, credentialId: null,
  action: 'vcs.manage', objectId: null, projectId: null, event: null, objectName: null, ip: null, userAgent: 'other',
  outcome: 'success', area:'apps', level:'base', details: {method, route},
});

it('names the operation of a generic audit record by its HTTP method', () => {
  expect(auditOperation(entry('POST', '/admin/vcs/connections'))).toBe('integrations.operation.create');
  expect(auditOperation(entry('PUT', '/admin/vcs/connections/:id/repositories/:repositoryId/projects'))).toBe('integrations.operation.update');
  expect(auditOperation(entry('PATCH', '/admin/plugins/:pluginKey'))).toBe('integrations.operation.update');
  expect(auditOperation(entry('DELETE', '/admin/plugins/:pluginKey'))).toBe('integrations.operation.delete');
  expect(auditOperation(entry('GET', '/admin/audit'))).toBeUndefined();
});

it('keeps the POST transport of an MCP read from being labelled as object creation', () => {
  expect(auditOperation({...entry('POST','/mcp/getIssue'),via:'mcp',action:'issue.view'})).toBeUndefined();
});
