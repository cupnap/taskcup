-- Older partial upgrades may have applied 4250 before it installed the storage bridge.
ALTER TABLE users ADD COLUMN IF NOT EXISTS language_inherited boolean NOT NULL DEFAULT false;
