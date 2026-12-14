CREATE FUNCTION issue_watchers_increment_inserted_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE issues i SET watchers_count=i.watchers_count+inserted.total
  FROM (
    SELECT issue_id,count(*)::int AS total FROM added_watchers GROUP BY issue_id
  ) inserted
  WHERE i.id=inserted.issue_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER issue_watchers_count ON issue_watchers;
CREATE TRIGGER issue_watchers_count AFTER DELETE OR UPDATE OF issue_id ON issue_watchers
  FOR EACH ROW EXECUTE FUNCTION issue_extras_refresh_participation_count('watchers_count');
CREATE TRIGGER issue_watchers_count_insert AFTER INSERT ON issue_watchers
  REFERENCING NEW TABLE AS added_watchers
  FOR EACH STATEMENT EXECUTE FUNCTION issue_watchers_increment_inserted_counts();
