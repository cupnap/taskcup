CREATE INDEX CONCURRENTLY IF NOT EXISTS query_filter_group_subscription_owner ON query_filter_subscriptions(owner_id) WHERE group_id IS NOT NULL;
