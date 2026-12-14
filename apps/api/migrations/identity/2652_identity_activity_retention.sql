CREATE INDEX directory_inactive_accounts ON users(activity_started_at,id)
WHERE status='active' AND NOT sysadmin AND NOT service_account AND NOT anonymous_author;

CREATE FUNCTION retain_directory_token_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO directory_account_activity(user_id,last_active_at)
  SELECT u.id,OLD.last_used_at FROM users u
  WHERE u.id=OLD.owner_id AND NOT u.service_account AND u.deleted_at IS NULL
  ON CONFLICT(user_id) DO UPDATE SET last_active_at=greatest(directory_account_activity.last_active_at,excluded.last_active_at);
  RETURN OLD;
END $$;
CREATE TRIGGER retain_directory_token_activity AFTER DELETE ON api_tokens
FOR EACH ROW WHEN(OLD.last_used_at IS NOT NULL) EXECUTE FUNCTION retain_directory_token_activity();
