ALTER TABLE mail_delivery ADD COLUMN bulk_project_id uuid, ADD COLUMN claim_worker_id uuid;

CREATE TABLE mail_delivery_workers (
  id uuid PRIMARY KEY,
  alive_until timestamptz NOT NULL
);

ALTER TABLE mail_delivery_turns DROP CONSTRAINT mail_delivery_turns_lane_check,
  ADD CONSTRAINT mail_delivery_turns_lane_check CHECK (lane IN ('security','transactional','bulk'));

CREATE FUNCTION mail_delivery_lane(notice_owner uuid,digest boolean,bulk_project uuid,security_kind text,verify_address boolean)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURN
  CASE WHEN security_kind IS NOT NULL OR verify_address THEN 'security'
       WHEN notice_owner IS NOT NULL OR digest OR bulk_project IS NOT NULL THEN 'bulk'
       ELSE 'transactional' END;

CREATE OR REPLACE FUNCTION register_mail_delivery_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mail_delivery_turns(lane,owner_id)
  VALUES (mail_delivery_lane(NEW.notice_owner_id,NEW.digest,NEW.bulk_project_id,NEW.security_kind,NEW.verify_address),
    coalesce(NEW.notice_owner_id,NEW.bulk_project_id,NEW.user_id))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
