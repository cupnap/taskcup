INSERT INTO core_backfills(name,constraint_relation,constraint_name)
SELECT 'schema.issues.sprint_fk',conrelid::regclass,conname
FROM pg_constraint
WHERE conrelid='issues'::regclass AND conname='issues_board_sprint_id_fkey'
  AND contype='f' AND NOT convalidated;
