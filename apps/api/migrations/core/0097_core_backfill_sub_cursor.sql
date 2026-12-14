-- A single event can have more recipients than fit in a background portion.
ALTER TABLE core_backfills ADD COLUMN last_sub_id uuid;
