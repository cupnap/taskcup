-- Upgrade a database that has already installed the earlier queue triggers.
CREATE OR REPLACE FUNCTION sync_updated_mail_delivery_heads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected record;
BEGIN
  -- PostgreSQL can hash or merge this equijoin without statistics on the transition tables.
  FOR affected IN
    WITH changed AS MATERIALIZED (
      SELECT o.queue_owner AS old_owner,n.queue_owner AS new_owner,o.state AS old_state,n.state AS new_state,
        o.available_at AS old_due,n.available_at AS new_due,
        mail_queue_lane(o.notice_owner_id,o.digest,o.bulk_project_id,o.security_kind,o.verify_address) AS old_lane,
        mail_queue_lane(n.notice_owner_id,n.digest,n.bulk_project_id,n.security_kind,n.verify_address) AS new_lane
      FROM old_rows o FULL JOIN new_rows n USING (id)
    ), updated AS (
      SELECT * FROM changed
      WHERE (old_state IN ('queued','retry') OR new_state IN ('queued','retry'))
        AND (old_owner,old_state,old_due,old_lane) IS DISTINCT FROM (new_owner,new_state,new_due,new_lane)
    )
    SELECT lane,queue_owner,bool_or(dispatched) AS dispatched FROM (
      SELECT old_owner AS queue_owner,old_lane AS lane,coalesce(new_state='preparing',false) AS dispatched FROM updated
        WHERE old_state IN ('queued','retry') AND old_due<'infinity'
      UNION ALL
      SELECT new_owner,new_lane,false FROM updated WHERE new_state IN ('queued','retry') AND new_due<'infinity'
    ) affected_owners WHERE queue_owner IS NOT NULL GROUP BY lane,queue_owner ORDER BY queue_owner,lane
  LOOP
    PERFORM refresh_mail_delivery_head(affected.lane,affected.queue_owner,affected.dispatched);
  END LOOP;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER sync_mail_delivery_heads_update AFTER UPDATE ON mail_delivery
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION sync_updated_mail_delivery_heads();
