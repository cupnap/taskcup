-- All API replicas sign cursors with the same key, including after restarts.
CREATE TABLE pagination_key (
  singleton boolean PRIMARY KEY CHECK (singleton),
  secret uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO pagination_key(singleton) VALUES (true);
