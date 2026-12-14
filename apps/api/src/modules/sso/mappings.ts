import type {AccessService,Transaction} from '../../core';

export async function notifyGroupChanges(tx:Transaction,access:AccessService,changed:string[],removed:boolean) {
  if (!changed.length) return;
  const {client} = tx;
  const {rows} = await client.query<{id:string}>(`
    SELECT project_id AS id FROM permission_assignments WHERE group_id=ANY($1::uuid[])
    UNION SELECT p.id FROM projects p JOIN project_permission_rules r ON r.scheme_id=p.permission_scheme_id
      WHERE r.principals && $2::text[]
    UNION SELECT project_id FROM permission_levels WHERE principals && $2::text[]`,[changed,changed.map(id=>'group:'+id)]);
  if (removed) await access.assertManagers(client,rows.map(row=>row.id));
  for (const {id:projectId} of rows) tx.publish({type:'permissions.changed',payload:{projectId}});
}

// Keep manually assigned memberships. Replacing a mapping invalidates only grants made with its previous attribute.
export async function withdrawMappings(tx:Transaction,access:AccessService,id:string,keep:{groupId:string;attribute:string}[]) {
  const {rows} = await tx.client.query<{group_id:string}>(`
    DELETE FROM permission_group_members m USING sso_synced_members s
    WHERE m.group_id=s.group_id AND m.user_id=s.user_id AND s.provider_id=$1 AND NOT EXISTS (
      SELECT FROM sso_group_maps g JOIN unnest($2::uuid[],$3::text[]) kept(id,attribute)
        ON kept.id=g.group_id AND kept.attribute=g.attribute
      WHERE g.provider_id=$1 AND g.group_id=s.group_id)
    RETURNING m.group_id`,[id,keep.map(m=>m.groupId),keep.map(m=>m.attribute)]);
  await notifyGroupChanges(tx,access,rows.map(row=>row.group_id),true);
}
