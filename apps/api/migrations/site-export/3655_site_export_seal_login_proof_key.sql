-- migrate.ts seals the existing key in integration_secrets in this transaction.
DROP TABLE account_login_proof_key;

-- A previous application image still selects the old relation. Its challenges
-- use a domain-separated fallback without storing or exposing the sealed key.
CREATE VIEW account_login_proof_key (singleton, secret) AS
SELECT singleton,encode(sha256(convert_to('taskcup/login-proof/rollback/v1:'||secret,'UTF8')),'hex') AS secret
FROM pagination_key;
