CREATE TABLE mail_verified_addresses (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  email text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE mail_verification_challenges (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '20 minutes',
  attempts integer NOT NULL DEFAULT 0
);

ALTER TABLE mail_delivery ADD COLUMN verify_address boolean NOT NULL DEFAULT false;
