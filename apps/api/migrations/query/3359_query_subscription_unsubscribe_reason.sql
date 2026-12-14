ALTER TABLE query_filter_subscriptions DROP CONSTRAINT query_filter_subscriptions_pause_reason_check,
  ADD CONSTRAINT query_filter_subscriptions_pause_reason_check
    CHECK (pause_reason IN ('filter-access','recipient-access','invalid-schedule','unsubscribed'));
