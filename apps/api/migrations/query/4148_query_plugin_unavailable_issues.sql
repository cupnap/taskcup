-- Issues of an app answer that the app could not see yet. They join the answer once it can.
ALTER TABLE plugin_query_precomputations ADD COLUMN unavailable_ids uuid[] NOT NULL DEFAULT '{}';
