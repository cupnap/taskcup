ALTER TABLE automation_rules
  ADD COLUMN webhook_secret_hash bytea,
  ADD CONSTRAINT automation_rules_webhook_secret_hash_check
    CHECK (octet_length(webhook_secret_hash)=32) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('automation.rule_webhook_hash_check','automation_rules','automation_rules_webhook_secret_hash_check');

CREATE TABLE automation_webhook_requests (
  rule_id uuid NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  delivery_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(rule_id,delivery_id)
);
CREATE INDEX automation_webhook_requests_retention ON automation_webhook_requests(received_at);
CREATE INDEX automation_webhook_requests_rule_rate ON automation_webhook_requests(rule_id,received_at);
