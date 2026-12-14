import {registerBackfill} from '../../core';

registerBackfill({
  name:'mail.delivery_turns',
  touches:['mail_delivery_turns'],
  async fill(client,after,size) {
    const {rows:[result]}=await client.query<{lastId:string|null;count:number}>(`
      WITH portion AS MATERIALIZED (
        SELECT id,notice_owner_id,digest,bulk_project_id,security_kind,verify_address,user_id,state
        FROM mail_delivery WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000') ORDER BY id LIMIT $2
      ), turns AS (
        INSERT INTO mail_delivery_turns(lane,owner_id)
        SELECT DISTINCT mail_delivery_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address),
          coalesce(notice_owner_id,bulk_project_id,user_id)
        FROM portion WHERE state IN ('queued','retry','preparing','sending')
        ORDER BY 1,2 ON CONFLICT DO NOTHING
      )
      SELECT (SELECT id FROM portion ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM portion
    `,[after,size]);
    return result!;
  },
});
