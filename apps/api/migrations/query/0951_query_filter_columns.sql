ALTER TABLE query_saved_filters
  ADD COLUMN columns text[] NOT NULL DEFAULT ARRAY['key','title'],
  ADD CHECK (cardinality(columns) BETWEEN 1 AND 50);
