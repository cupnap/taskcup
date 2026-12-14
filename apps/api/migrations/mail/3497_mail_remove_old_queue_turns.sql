DROP FUNCTION claim_mail_unlocked_head(text,integer,boolean);
DROP FUNCTION wake_mail_delivery_heads(integer,integer);
DROP FUNCTION try_refresh_mail_delivery_head(text,text,boolean,bigint,bigint);
DROP FUNCTION mail_queue_join(text,bigint,bigint,bigint);
DROP FUNCTION mail_queue_front(text);
DROP FUNCTION mail_dispatch_index_ready();

ALTER TABLE mail_delivery_queue_heads DROP COLUMN last_dispatch,DROP COLUMN arrival,DROP COLUMN arrival_order;
ALTER TABLE mail_delivery_head_refreshes DROP COLUMN arrival,DROP COLUMN arrival_order;
DROP FUNCTION mail_queue_turn();
DROP SEQUENCE mail_delivery_dispatch_turn;
DROP SEQUENCE mail_delivery_arrival_turn;
DROP SEQUENCE mail_delivery_age_turn;

COMMENT ON TABLE mail_delivery_queue_heads IS
  'One head per owner and lane. Ready turns are ordered by coalesce(due_since,ready_at), then by owner.';
COMMENT ON COLUMN mail_delivery_head_refreshes.ready_at IS
  'Orders maintenance work within its lane. A blocked refresh yields to others while keeping joined_at.';
