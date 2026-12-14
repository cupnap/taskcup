-- A NULL zone lets the first browser sign-in initialize existing accounts.
ALTER TABLE users ADD COLUMN time_zone text;
