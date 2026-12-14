CREATE TABLE permission_change_epoch (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  epoch bigint NOT NULL DEFAULT 0
);
INSERT INTO permission_change_epoch DEFAULT VALUES;
