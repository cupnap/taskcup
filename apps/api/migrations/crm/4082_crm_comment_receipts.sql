ALTER TABLE crm_deliveries ADD COLUMN comment_change text CHECK (comment_change IN ('created','edited','deleted'));

CREATE TABLE crm_comment_receipts (
  record_id uuid REFERENCES crm_records(id) ON DELETE CASCADE,
  comment_id uuid,
  initial_event_id uuid NOT NULL,
  revision integer,
  deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (record_id,comment_id)
);

CREATE INDEX crm_comment_receipts_deleted ON crm_comment_receipts(updated_at,record_id,comment_id) WHERE deleted;
