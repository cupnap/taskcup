CREATE TABLE issue_attachment_s3_stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint text NOT NULL,
  region text NOT NULL,
  bucket text NOT NULL,
  prefix text NOT NULL,
  UNIQUE (endpoint,region,bucket,prefix)
);

ALTER TABLE issue_attachment_settings
  ADD COLUMN s3_store_id uuid REFERENCES issue_attachment_s3_stores;

CREATE TABLE issue_attachment_s3_objects (
  -- No attachment FK: keep deletion work after the attachment row goes away.
  attachment_id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES issue_attachment_s3_stores,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','copied','ready','delete')),
  byte_count bigint,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  uncertain_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  CHECK ((byte_count IS NOT NULL AND byte_count > 0) OR (byte_count IS NULL AND state IN ('pending','delete')))
);

CREATE INDEX issue_attachment_s3_queue
  ON issue_attachment_s3_objects(due_at,attachment_id) WHERE state <> 'ready';

CREATE FUNCTION capture_issue_attachment_s3_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO issue_attachment_s3_objects(attachment_id,store_id)
      SELECT NEW.id,s3_store_id FROM issue_attachment_settings WHERE singleton AND s3_store_id IS NOT NULL;
    RETURN NEW;
  END IF;
  UPDATE issue_attachment_s3_objects SET state='delete',attempts=0,due_at=clock_timestamp()
    WHERE attachment_id=OLD.id;
  RETURN OLD;
END
$$;

CREATE TRIGGER issue_attachment_s3_location
  AFTER INSERT OR DELETE ON issue_attachments FOR EACH ROW EXECUTE FUNCTION capture_issue_attachment_s3_location();
