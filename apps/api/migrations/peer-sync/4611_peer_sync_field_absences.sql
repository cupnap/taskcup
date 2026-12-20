-- A field the source leaves out of its list: missing until a later reading confirms it, answered while an issue still brings
-- its value, then hidden. Once the closing is certain, a field without values entered in Taskcup is withdrawn and stays hidden;
-- otherwise only the source's values leave it, up to the remote id in withdrawn_after, and the field is kept.
ALTER TABLE peer_project_environment_refs
  ADD COLUMN absence text CHECK (absence IN ('missing','answered','hidden','withdrawn','withdrawing','kept')),
  ADD COLUMN missing_since timestamptz,
  ADD COLUMN seen_on text,
  ADD COLUMN withdrawn_after text;
