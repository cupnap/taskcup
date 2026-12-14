ALTER TABLE users ADD COLUMN status text GENERATED ALWAYS AS (
  CASE WHEN NOT active THEN 'inactive'
       WHEN password_hash IS NULL THEN 'invited'
       ELSE 'active' END
) STORED;

CREATE INDEX users_by_name ON users (name, id);
