CREATE TABLE export_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  max_rows integer CHECK (max_rows BETWEEN 1 AND 200000)
);

INSERT INTO export_settings DEFAULT VALUES;
