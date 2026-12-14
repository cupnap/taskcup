import type {Transaction} from '../../core';
import {appendAudit, auditContext} from '../../core/audit';

export async function revokeGuestAdminRoles({client, publish}: Transaction, userId: string) {
  const {rows} = await client.query<{project_id:string}>(
    'SELECT project_id FROM policy_revoke_guest_admin($1, NOT EXISTS (SELECT FROM policy_guests WHERE user_id=$1))', [userId]);
  const context = auditContext.getStore();
  for (const {project_id:projectId} of rows) {
    if (context) await appendAudit(client, {id:userId}, {...context, projectId, action:'project.members.manage',
      subject:{event:'guestProjectAdminRevoked',name:null}});
    publish({type:'permissions.changed', payload:{projectId}});
  }
}
