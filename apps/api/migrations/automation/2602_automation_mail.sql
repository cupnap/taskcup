ALTER TABLE mail_delivery
  ADD COLUMN notice_template text,
  ADD COLUMN notice_reference text,
  ADD COLUMN notice_verified_at timestamptz,
  ADD CONSTRAINT mail_notice_shape CHECK (num_nonnulls(notice_template,notice_reference,notice_verified_at) IN (0,3)) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.mail_delivery.notice_shape','mail_delivery','mail_notice_shape');
