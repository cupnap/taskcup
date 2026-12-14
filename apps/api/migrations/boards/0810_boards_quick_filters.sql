ALTER TABLE boards ADD COLUMN quick_filters jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(quick_filters)='array' AND jsonb_array_length(quick_filters)<=10);
