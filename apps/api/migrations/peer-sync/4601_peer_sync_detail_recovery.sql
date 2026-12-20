-- A checkpoint says whether this release has kept the details of its pass up. The previous release saves checkpoints
-- without that word, so whatever its replica reads during a rolling upgrade is read again once it is gone. Nothing here changes what it stores or expects.
-- Until recovery_until a pass that has just caught up with its source reads the waiting pages.
ALTER TABLE peer_project_passes ADD COLUMN IF NOT EXISTS recovery_until timestamptz,
  -- Set once edits of the project are allowed to reach the source, and kept after that is switched off.
  ADD COLUMN IF NOT EXISTS wrote_back boolean NOT NULL DEFAULT false,
  -- While Taskcup cannot store files the pass downloads none. Every failure in a row doubles the pause.
  ADD COLUMN IF NOT EXISTS storage_retry_at timestamptz,
  ADD COLUMN IF NOT EXISTS storage_failures smallint NOT NULL DEFAULT 0;

-- Separate pending pages let a new source revision preempt a partial recovery
-- read. Neither the live detail queue nor the binding table needs rewriting.
CREATE TABLE IF NOT EXISTS peer_project_recovery_pages (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  -- An issue waits as a whole until the source says which kinds of details it has.
  kind text NOT NULL CHECK (kind IN ('comment','attachment','worklog','issue')),
  reading_id uuid NOT NULL DEFAULT gen_random_uuid(),
  withdrawing boolean NOT NULL DEFAULT false,
  reread boolean NOT NULL DEFAULT false,
  attempts smallint NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT '-infinity',
  cursor text,
  -- How many pages this reading has passed, and the cursor of the last one whose number was a power of two:
  -- cursors that lead in a circle meet it again.
  passed integer NOT NULL DEFAULT 0,
  landmark text,
  -- Files of the current page that were tried without success. The next attempt goes on to the others.
  tried text[] NOT NULL DEFAULT '{}',
  -- The source shows the issue but refuses this kind of its details.
  refused boolean NOT NULL DEFAULT false,
  -- Files of the transfer itself that Taskcup could not store: they hold the connection as its other pending work does.
  unkept boolean NOT NULL DEFAULT false,
  PRIMARY KEY(binding_id,kind)
);
CREATE INDEX IF NOT EXISTS peer_project_recovery_turn ON peer_project_recovery_pages(site_id,retry_at,binding_id,kind);

-- Whether the present token has read a kind of details of any issue. Until it has, enough refusals close the kind to the
-- whole pass until retry_at.
CREATE TABLE IF NOT EXISTS peer_project_refused_details (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comment','attachment','worklog')),
  answered boolean NOT NULL DEFAULT false,
  refusals smallint NOT NULL DEFAULT 1,
  retry_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY(site_id,kind)
);

-- A connection's projects share the same token. Every recovery request moves
-- next_at by its price, and a refusal over the limit raises the price (pace).
-- Each new token is the next generation, and replies to the earlier ones no longer count.
CREATE TABLE IF NOT EXISTS peer_project_recovery_limits (
  source_site_id uuid PRIMARY KEY REFERENCES peer_sites ON DELETE CASCADE,
  next_at timestamptz NOT NULL,
  pace real NOT NULL DEFAULT 1,
  generation integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS peer_project_source_cooldowns (
  source_site_id uuid PRIMARY KEY REFERENCES peer_sites ON DELETE CASCADE,
  retry_at timestamptz NOT NULL
);

-- Finish a long live read before repeating it for a newer issue revision.
ALTER TABLE peer_project_detail_pages ADD COLUMN IF NOT EXISTS reread boolean NOT NULL DEFAULT false,
  -- Taskcup could not store a file of an earlier page of this reading.
  ADD COLUMN IF NOT EXISTS unkept boolean NOT NULL DEFAULT false;
