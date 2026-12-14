INSERT INTO core_backfills(name,completed_at)
SELECT 'query.subscription_opt_outs',CASE WHEN EXISTS (SELECT FROM query_filter_subscription_opt_outs) THEN NULL ELSE now() END;
