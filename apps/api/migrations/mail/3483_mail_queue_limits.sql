CREATE TABLE mail_delivery_limits (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  owner_in_flight integer NOT NULL CHECK (owner_in_flight>0),
  worker_batch integer NOT NULL CHECK (worker_batch BETWEEN 1 AND 64),
  subscription_pending integer NOT NULL CHECK (subscription_pending>0)
);
