CREATE TABLE security_detect_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  pattern text CHECK (char_length(pattern) BETWEEN 1 AND 256),
  keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(keywords) <= 50),
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  action text NOT NULL CHECK (action IN ('alert','notify')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (pattern IS NOT NULL OR cardinality(keywords) > 0)
);
CREATE INDEX security_detect_rules_order ON security_detect_rules(name,id);
ALTER TABLE security_detect_dlp_findings ADD COLUMN rule_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE security_detect_alerts ADD COLUMN rule_ids uuid[] NOT NULL DEFAULT '{}';
