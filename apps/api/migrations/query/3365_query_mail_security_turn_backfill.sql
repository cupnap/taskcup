INSERT INTO core_backfills(name,completed_at)
SELECT 'mail.delivery_turns',CASE WHEN EXISTS (SELECT FROM mail_delivery) THEN NULL ELSE now() END;
