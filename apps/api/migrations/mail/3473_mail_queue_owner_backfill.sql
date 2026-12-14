-- Waiting mail from before the owner column gets its owner from the mail.queue_owners background fill.
INSERT INTO core_backfills(name,completed_at)
SELECT 'mail.queue_owners',CASE WHEN EXISTS (
  SELECT FROM mail_delivery WHERE state IN ('queued','retry') AND queue_owner IS NULL
) THEN NULL ELSE now() END;
